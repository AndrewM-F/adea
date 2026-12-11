import { createHash } from 'node:crypto'
import type { LeadChildTerminalEvidence } from '@adea-ai/db'
import { isSealedMessageBody, type SealedMessageBody } from '@adea-ai/types'
import type {
  ApiLeadChildAllowance,
  ApiLeadTurnChildrenQuery,
  ApiLeadTurnChildCancelResponse,
  ApiLeadTurnChildrenResponse,
  ApiLeadTurnChildTargetResponse,
  ApiLeadTurnStatus,
  ApiLeadTurnProgressResponse,
  LeadTurnRuntimeState,
  LeadTurnReasonCode,
  LeadTurnUnknownCause,
} from '@adea-ai/api-client'
import type { ApiModelFundingSource } from '@adea-ai/api-client/model-connections'
import {
  leadTurnChildrenQuery,
  projectLeadTurnChildCancel,
  projectLeadTurnChildrenPage,
} from './lead-turn-children'
import { LeadRuntimeRefusal } from './lead-runtime-refusal'

export type LeadRuntimeScope = Readonly<{ workspaceId: string; intentId: string; userId: string }>
export type LeadRuntimeAuthority = Readonly<{
  intentId: string
  messageId: string
  workspaceId: string
  controlPlaneWorkspaceId: string
  originalActorRef: `user:${string}`
  /**
   * The intent's immutable admission instant (ISO). Prepare and dispatch send it as the command's
   * `issuedAt`, so a retry from any process repeats the first attempt's value and CP, which binds
   * the idempotency key to a digest including `issuedAt`, treats it as the same command.
   */
  admittedAt?: string
  /** Exact admission target retained on the intent; absent for legacy admissions. */
  handoffTarget?: Readonly<{
    runtimeSessionId: string
    taskId?: string
    observedGeneration: number
  }>
  /** Exact requested lead choice from the immutable intent; null or absent means workspace default. */
  requestedLeadSelection?: Readonly<{ selectionRef: string; selectionRevision: number }> | null
  /** Exact payer kind asked for on the immutable intent; null or absent leaves it to the selection. */
  requestedFundingSource?: ApiModelFundingSource | null
}>
export type LeadRuntimeBinding = Readonly<{
  schemaVersion: 'pi-lead-dispatch/v1'
  dispatchId: string
  intentId: string
  executionId: string
  attemptId: string
  runtimeSessionId: string
}>
export type LeadPreparedSelection = Readonly<{
  workspaceId: string
  intentId: string
  executionId: string
  attemptId: string
  selectionRef: string
  selectionRevision: number
  preparationRef: string
  expiresAt: string
  /** Absent when the control plane predates the disclosure; shown as not disclosed. */
  childAllowance?: ApiLeadChildAllowance
  /** The funding source the preparation's payer disclosure names; never stored as authority. */
  fundingSource?: ApiModelFundingSource
}>
export type LeadRuntimeObservation = LeadRuntimeBinding &
  Readonly<{
    state: LeadTurnRuntimeState
    observedAt: string
  }>
export type LeadRuntimeStored = Omit<
  ApiLeadTurnStatus,
  'schemaVersion' | 'availability' | 'reasonCode'
>
/** Adapter implementation uses the published SDK and existing authorized composition. */
export type LeadRuntimeAdapter = {
  /** Resolves durable admission only. Must not call a model or mint a runtime session. */
  prepare?: (input: LeadRuntimeAuthority) => Promise<LeadPreparedSelection>
  /** Reads a retained receipt by canonical intent. Never admits, funds or starts execution. */
  lookup?: (input: LeadRuntimeAuthority) => Promise<unknown>
  dispatch(
    input: LeadRuntimeAuthority,
    dispatchKey: string,
    prepared: LeadPreparedSelection
  ): Promise<unknown>
  /** Read-only retained children; absent support never disables existing lead operations. */
  children?: (
    input: LeadRuntimeAuthority,
    dispatchId: string,
    page: ApiLeadTurnChildrenQuery
  ) => Promise<unknown>
  /** Cancels one child of the dispatch on the original actor's command; the lead keeps running. */
  childCancel?: (
    input: LeadRuntimeAuthority,
    dispatchId: string,
    delegationId: string,
    issuedAt: string
  ) => Promise<unknown>
  /** Display-only native target; optional installed SDK support grants no control. */
  childTarget?: (
    input: LeadRuntimeAuthority,
    dispatchId: string,
    delegationId: string
  ) => Promise<unknown>
  /** Exact retained J1 terminal event with CP-only current publication authority. */
  childPublicationCurrent?: (
    input: LeadRuntimeAuthority,
    binding: LeadRuntimeBinding,
    preparationRef: string,
    delegationId: string
  ) => Promise<LeadChildTerminalEvidence>
  status(input: LeadRuntimeAuthority, dispatchId: string): Promise<unknown>
  progress(input: LeadRuntimeAuthority, dispatchId: string, afterSequence: number): Promise<unknown>
  /** `issuedAt` is the persisted cancel-request instant, repeated by every retry of the cancel. */
  cancel(
    input: LeadRuntimeAuthority,
    dispatchId: string,
    cancelKey: string,
    issuedAt?: string
  ): Promise<unknown>
  /** Current authoritative grant, selection and payer must match this exact execution/attempt. */
  assertPublicationCurrent?: (
    input: LeadRuntimeAuthority &
      LeadRuntimeBinding &
      LeadPreparedSelection &
      Readonly<{ resultContentDigest: string }>
  ) => Promise<void>
}
/**
 * `read` observes or reconciles an admission, including archived history. `cancel` is the original
 * actor's cancellation. `effect` admits new work: prepare and dispatch, active-only and fence-gated.
 */
export type LeadRuntimeAuthorityPurpose = 'cancel' | 'effect' | 'read'
/**
 * Authority one runtime operation obtained for itself, for its own scope only. It is created and
 * consumed inside that operation and is never stored, so no later call can reuse it.
 */
type LeadRuntimeHeldAuthority = Readonly<{
  purpose: 'cancel' | 'effect'
  userId: string
  authority: LeadRuntimeAuthority
}>
function holdAuthority(
  scope: LeadRuntimeScope,
  purpose: 'cancel' | 'effect',
  authority: LeadRuntimeAuthority
): LeadRuntimeHeldAuthority {
  return Object.freeze({ purpose, userId: scope.userId, authority })
}
/** Re-checks an operation's held authority against its own scope; it grants nothing new. */
function checkedHeld(scope: LeadRuntimeScope, held: LeadRuntimeHeldAuthority) {
  if (
    held.userId !== scope.userId ||
    held.authority.intentId !== scope.intentId ||
    held.authority.workspaceId !== scope.workspaceId
  )
    throw new Error('Lead turn unavailable')
  return held.authority
}
/** The authority and stored row a caller read for `read` in the same request, for `statusFromSeed`. */
export type LeadRuntimeStatusSeed = Readonly<{
  authority: LeadRuntimeAuthority
  stored: LeadRuntimeStored | undefined
}>
export type LeadRuntimeStore = {
  authorize(
    scope: LeadRuntimeScope,
    purpose: LeadRuntimeAuthorityPurpose
  ): Promise<LeadRuntimeAuthority>
  /**
   * Stored row for `read`, which is the default. A mutation purpose is passed only by the runtime
   * operation that authorized that same purpose for this call.
   */
  read(
    scope: LeadRuntimeScope,
    purpose?: LeadRuntimeAuthorityPurpose
  ): Promise<LeadRuntimeStored | undefined>
  prepare(scope: LeadRuntimeScope, prepared: LeadPreparedSelection): Promise<void>
  pending(scope: LeadRuntimeScope, prepared: LeadPreparedSelection): Promise<void>
  observe(scope: LeadRuntimeScope, value: LeadRuntimeObservation): Promise<LeadRuntimeStored>
  /** Persists an actual sessionful lookup binding without inferring a runtime state. */
  recover(scope: LeadRuntimeScope, binding: LeadRuntimeBinding): Promise<LeadRuntimeStored>
  cancelRequested(scope: LeadRuntimeScope): Promise<void>
  /** Calls check after canonical locks, then atomically appends Message and publication receipt. */
  publish(
    scope: LeadRuntimeScope,
    binding: LeadRuntimeBinding,
    body: Readonly<{ bodySealed: SealedMessageBody }>,
    check: () => Promise<void>
  ): Promise<string>
}
const sha256 = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`

/**
 * The answer a completed lead turn publishes, and the digest its machine attests for it: the answer
 * the machine sealed for the turn's prompt, which Adea stores without opening. Anything else is
 * withheld.
 */
function leadAnswer(
  output: Record<string, unknown>,
  authority: Readonly<{ controlPlaneWorkspaceId: string; messageId: string }>
):
  | Readonly<{
      body: Readonly<{ bodySealed: SealedMessageBody }>
      digest: string
    }>
  | undefined {
  const seal = record(output.sealed) ? output.sealed : {}
  const bodySealed = {
    workspaceId: authority.controlPlaneWorkspaceId,
    messageId: authority.messageId,
    field: 'answer' as const,
    ckv: seal.ckv,
    nonce: seal.nonce,
    ciphertext: seal.ciphertext,
  }
  if (Object.keys(seal).length !== 3 || !isSealedMessageBody(bodySealed)) return undefined
  // The machine attests the seal by the digest of its canonical JSON.
  const canonical = JSON.stringify({
    ciphertext: bodySealed.ciphertext,
    ckv: bodySealed.ckv,
    nonce: bodySealed.nonce,
  })
  return { body: { bodySealed }, digest: sha256(canonical) }
}

const STATES = [
  'starting',
  'running',
  'awaiting_input',
  'cancelling',
  'completed',
  'failed',
  'cancelled',
  'timed_out',
  'unknown',
] as const
const isState = (value: unknown): value is LeadTurnRuntimeState =>
  STATES.includes(value as LeadTurnRuntimeState)
/** The Control Plane's fixed words for why a run was left `unknown`; anything else is dropped. */
const UNKNOWN_CAUSES = [
  'sqlite_busy',
  'sqlite_error',
  'admission_changed',
  'clock_regressed',
  'provider_error',
  'model_unanswered',
  'aborted',
  'other',
] as const
const isUnknownCause = (value: unknown): value is LeadTurnUnknownCause =>
  UNKNOWN_CAUSES.includes(value as LeadTurnUnknownCause)
const record = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const cpId = (prefix: string, value: unknown) =>
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - pattern built from a repo constant or escaped value, anchored; not attacker input
  typeof value === 'string' && new RegExp(`^${prefix}_[0-9A-HJKMNP-TV-Z]{26}$`).test(value)
function binding(value: unknown, intentId: string, prior?: LeadRuntimeStored): LeadRuntimeBinding {
  if (
    !record(value) ||
    value.schemaVersion !== 'pi-lead-dispatch/v1' ||
    value.intentId !== intentId ||
    typeof value.dispatchId !== 'string' ||
    !/^dispatch_[a-f0-9]{32}$/.test(value.dispatchId) ||
    !cpId('exe', value.executionId) ||
    !cpId('att', value.attemptId) ||
    !cpId('ses', value.runtimeSessionId)
  )
    throw new Error('RUNTIME_RESPONSE_INVALID')
  for (const key of ['dispatchId', 'executionId', 'attemptId', 'runtimeSessionId'] as const)
    if (prior?.[key] !== undefined && prior[key] !== value[key])
      throw new Error('RUNTIME_RESPONSE_INVALID')
  return {
    schemaVersion: 'pi-lead-dispatch/v1',
    intentId,
    dispatchId: value.dispatchId,
    executionId: value.executionId as string,
    attemptId: value.attemptId as string,
    runtimeSessionId: value.runtimeSessionId as string,
  }
}
const REQUESTED_MODEL_MISMATCH = 'REQUESTED_MODEL_MISMATCH'
/** A requested lead choice is exact: any other prepared selection or revision is not admissible. */
function requestedLeadMatches(
  authority: LeadRuntimeAuthority,
  value: Readonly<{ selectionRef: string; selectionRevision: number }>
) {
  const requested = authority.requestedLeadSelection
  return (
    !requested ||
    (requested.selectionRef === value.selectionRef &&
      requested.selectionRevision === value.selectionRevision)
  )
}
export const REQUESTED_PAYER_MISMATCH = 'REQUESTED_PAYER_MISMATCH'
/**
 * A requested payer is exact: a preparation must disclose that funding source. One that names no
 * source, or another, is refused; the runtime never picks a different payer for the person.
 */
export function requestedPayerMatches(
  authority: Pick<LeadRuntimeAuthority, 'requestedFundingSource'>,
  fundingSource: string | undefined
) {
  const requested = authority.requestedFundingSource
  return !requested || requested === fundingSource
}
function prepared(value: LeadPreparedSelection, authority: LeadRuntimeAuthority, now: Date) {
  if (
    value.intentId !== authority.intentId ||
    value.workspaceId !== authority.controlPlaneWorkspaceId ||
    !cpId('exe', value.executionId) ||
    !cpId('att', value.attemptId) ||
    !/^msel_[a-f0-9]{32}$/.test(value.selectionRef) ||
    !Number.isSafeInteger(value.selectionRevision) ||
    value.selectionRevision < 1 ||
    !/^prep_[a-f0-9]{32}$/.test(value.preparationRef) ||
    typeof value.expiresAt !== 'string' ||
    !Number.isFinite(Date.parse(value.expiresAt)) ||
    Date.parse(value.expiresAt) <= now.getTime()
  )
    throw new Error('RUNTIME_RESPONSE_INVALID')
  return value
}

/** A seed is the caller's own read of this scope's turn; any other turn is refused. */
function seeded(scope: LeadRuntimeScope, seed: LeadRuntimeStatusSeed) {
  if (
    seed.authority.intentId !== scope.intentId ||
    seed.authority.workspaceId !== scope.workspaceId
  )
    throw new Error('Lead turn unavailable')
  return seed.authority
}

export function createLeadTurnRuntime(
  options: Readonly<{
    store: LeadRuntimeStore
    adapter?: LeadRuntimeAdapter | null
    /** Must verify a persisted exact funding display and original user's confirmation before inference. */
    authorizeConfirmedStart?: (
      authority: LeadRuntimeAuthority,
      prepared: LeadPreparedSelection
    ) => Promise<LeadPreparedSelection>
    now?: () => Date
  }>
) {
  const { store, adapter } = options
  const now = options.now ?? (() => new Date())
  /** Ordinary readers request only `read`. A mutation purpose needs the same operation's held authority. */
  function storedRecord(
    scope: LeadRuntimeScope,
    purpose: LeadRuntimeAuthorityPurpose,
    held?: LeadRuntimeHeldAuthority
  ) {
    if (purpose !== 'read') {
      if (!held || held.purpose !== purpose) throw new Error('Lead turn unavailable')
      checkedHeld(scope, held)
    }
    return store.read(scope, purpose)
  }
  async function projection(
    scope: LeadRuntimeScope,
    reasonCode?: LeadTurnReasonCode,
    held?: LeadRuntimeHeldAuthority,
    readinessReason?: string
  ): Promise<ApiLeadTurnStatus> {
    const authority = held ? checkedHeld(scope, held) : await store.authorize(scope, 'read')
    const stored = await storedRecord(scope, held?.purpose ?? 'read', held)
    return project(authority, stored, reasonCode, readinessReason)
  }
  /**
   * The status a reader sees for an authority and its stored runtime row, both read under that
   * reader's proof. Pure: it reads nothing, so a caller that read many turns under one proof
   * projects each without reading it again.
   */
  function project(
    authority: LeadRuntimeAuthority,
    stored: LeadRuntimeStored | undefined,
    reasonCode?: LeadTurnReasonCode,
    readinessReason?: string
  ): ApiLeadTurnStatus {
    return {
      schemaVersion: 'adea-lead-turn/v1',
      intentId: authority.intentId,
      messageId: authority.messageId,
      state: stored?.state ?? 'blocked',
      ...(stored?.dispatchId ? { dispatchId: stored.dispatchId } : {}),
      ...(stored?.executionId ? { executionId: stored.executionId } : {}),
      ...(stored?.attemptId ? { attemptId: stored.attemptId } : {}),
      ...(stored?.selectionRef ? { selectionRef: stored.selectionRef } : {}),
      ...(stored?.selectionRevision ? { selectionRevision: stored.selectionRevision } : {}),
      ...(authority.handoffTarget ? { handoffTarget: authority.handoffTarget } : {}),
      ...(stored?.preparationRef ? { preparationRef: stored.preparationRef } : {}),
      ...(stored?.preparationExpiresAt
        ? { preparationExpiresAt: stored.preparationExpiresAt }
        : {}),
      ...(stored?.childAllowance ? { childAllowance: stored.childAllowance } : {}),
      ...(stored?.runtimeSessionId ? { runtimeSessionId: stored.runtimeSessionId } : {}),
      ...(stored?.runtimeNodeRefId ? { runtimeNodeRefId: stored.runtimeNodeRefId } : {}),
      ...(stored?.observedAt ? { observedAt: stored.observedAt } : {}),
      ...(stored?.cancelRequestedAt ? { cancelRequestedAt: stored.cancelRequestedAt } : {}),
      ...(stored?.publishedMessageId ? { publishedMessageId: stored.publishedMessageId } : {}),
      availability: reasonCode || !adapter ? 'unavailable' : 'available',
      ...(reasonCode
        ? { reasonCode, ...(readinessReason ? { readinessReason } : {}) }
        : !adapter
          ? { reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE' }
          : {}),
    }
  }
  /**
   * Records what the machine answered. `known` is the stored row this same call already read (or
   * wrote) under its own proof; without it the row is read again. The store re-checks the binding
   * against the locked row either way.
   */
  async function observation(
    scope: LeadRuntimeScope,
    value: unknown,
    held?: LeadRuntimeHeldAuthority,
    known?: Readonly<{ stored: LeadRuntimeStored | undefined }>
  ) {
    const prior = known ? known.stored : await storedRecord(scope, held?.purpose ?? 'read', held)
    const bound = binding(value, scope.intentId, prior)
    if (!record(value) || !isState(value.state)) throw new Error('RUNTIME_RESPONSE_INVALID')
    const at =
      record(value.status) && typeof value.status.observedAt === 'string'
        ? value.status.observedAt
        : now().toISOString()
    if (!Number.isFinite(Date.parse(at))) throw new Error('RUNTIME_RESPONSE_INVALID')
    const stored = await store.observe(scope, { ...bound, state: value.state, observedAt: at })
    return { bound, stored }
  }
  /** The projection a failed runtime call answers: the reason it failed, over the stored row. */
  function failed(scope: LeadRuntimeScope, error: unknown, held?: LeadRuntimeHeldAuthority) {
    if (error instanceof LeadRuntimeRefusal)
      return projection(scope, 'MODEL_NOT_READY', held, error.readinessReason)
    return projection(
      scope,
      error instanceof Error && error.message === 'RUNTIME_RESPONSE_INVALID'
        ? 'RUNTIME_RESPONSE_INVALID'
        : error instanceof Error && error.message === REQUESTED_MODEL_MISMATCH
          ? 'REQUESTED_MODEL_MISMATCH'
          : error instanceof Error && error.message === REQUESTED_PAYER_MISMATCH
            ? 'REQUESTED_PAYER_MISMATCH'
            : 'RUNTIME_UNAVAILABLE',
      held
    )
  }
  async function guarded(
    scope: LeadRuntimeScope,
    work: () => Promise<void>,
    held?: LeadRuntimeHeldAuthority
  ) {
    try {
      await work()
      return await projection(scope, undefined, held)
    } catch (error) {
      return failed(scope, error, held)
    }
  }
  /**
   * A reader's status poll: recovers a dispatch-pending turn's binding from its receipt, records
   * the machine's answer, and publishes a completed turn's answer. With a seed (the authority and
   * stored row the caller read for `read` in this request) the turn is not read again: a poll with
   * nothing to record projects the seed, and one that records an answer projects the row the store
   * returned. A publication attempt or a failure reads the turn again (`fresh: false`).
   */
  async function statusRead(
    scope: LeadRuntimeScope,
    seed?: LeadRuntimeStatusSeed
  ): Promise<Readonly<{ status: ApiLeadTurnStatus; fresh: boolean }>> {
    const authority = seed ? seeded(scope, seed) : await store.authorize(scope, 'read')
    let prior = seed ? seed.stored : await store.read(scope)
    if (!adapter)
      return seed
        ? { status: project(authority, prior, 'ADMISSION_SERVICE_UNAVAILABLE'), fresh: true }
        : { status: await projection(scope, 'ADMISSION_SERVICE_UNAVAILABLE'), fresh: false }
    let attempted = false
    let withheld = false
    try {
      if (!prior?.dispatchId && prior?.state === 'dispatch_pending' && adapter.lookup) {
        const value = await adapter.lookup(authority)
        if (
          !record(value) ||
          value.schemaVersion !== 'pi-lead-lookup/v1' ||
          value.workspaceId !== authority.controlPlaneWorkspaceId ||
          value.intentId !== scope.intentId ||
          (value.receipt !== null && !record(value.receipt))
        )
          throw new Error('RUNTIME_RESPONSE_INVALID')
        if (value.receipt !== null) {
          const receipt = value.receipt as Record<string, unknown>
          if (
            !['dispatching', 'dispatched', 'reconciliation_required'].includes(
              receipt.state as string
            ) ||
            typeof receipt.dispatchId !== 'string' ||
            !/^dispatch_[a-f0-9]{32}$/.test(receipt.dispatchId) ||
            !cpId('exe', receipt.executionId) ||
            !cpId('att', receipt.attemptId) ||
            receipt.executionId !== prior.executionId ||
            receipt.attemptId !== prior.attemptId
          )
            throw new Error('RUNTIME_RESPONSE_INVALID')
          if (receipt.runtimeSessionId !== undefined) {
            const recovered = binding(
              { ...receipt, schemaVersion: 'pi-lead-dispatch/v1', intentId: scope.intentId },
              scope.intentId,
              prior
            )
            // Recheck current audience after the transport await; the repository holds the same pins at commit.
            await store.authorize(scope, 'read')
            prior = await store.recover(scope, recovered)
          }
        }
      }
      if (prior?.dispatchId) {
        const pinned = prior
        const value = await adapter.status(authority, pinned.dispatchId!)
        const observed = await observation(scope, value, undefined, { stored: pinned })
        prior = observed.stored
        const answer =
          record(value) &&
          value.state === 'completed' &&
          record(value.status) &&
          record(value.status.result) &&
          record(value.status.result.output)
            ? leadAnswer(value.status.result.output, authority)
            : undefined
        if (record(value) && value.state === 'completed') {
          attempted = true
          if (
            !answer ||
            !adapter.assertPublicationCurrent ||
            !pinned.selectionRef ||
            !pinned.selectionRevision ||
            !pinned.preparationRef ||
            !pinned.preparationExpiresAt
          )
            withheld = true
          else
            try {
              await store.publish(scope, observed.bound, answer.body, () =>
                adapter.assertPublicationCurrent!({
                  ...authority,
                  ...observed.bound,
                  workspaceId: authority.controlPlaneWorkspaceId,
                  selectionRef: pinned.selectionRef!,
                  selectionRevision: pinned.selectionRevision!,
                  preparationRef: pinned.preparationRef!,
                  expiresAt: pinned.preparationExpiresAt!,
                  resultContentDigest: answer.digest,
                })
              )
            } catch {
              withheld = true
            }
        }
      }
    } catch (error) {
      return { status: await failed(scope, error), fresh: false }
    }
    if (withheld) return { status: await projection(scope, 'PUBLICATION_WITHHELD'), fresh: false }
    if (attempted || !seed) return { status: await projection(scope), fresh: false }
    return { status: project(authority, prior), fresh: true }
  }
  return {
    snapshot: (scope: LeadRuntimeScope) => projection(scope),
    /** `snapshot` for a turn whose authority and stored row the caller already read for `read`. */
    project: (authority: LeadRuntimeAuthority, stored: LeadRuntimeStored | undefined) =>
      project(authority, stored),
    async prepare(scope: LeadRuntimeScope) {
      const authority = await store.authorize(scope, 'effect')
      const held = holdAuthority(scope, 'effect', authority)
      if (!adapter?.prepare) return projection(scope, 'ADMISSION_SERVICE_UNAVAILABLE', held)
      return guarded(
        scope,
        async () => {
          const selected = prepared(await adapter.prepare!(authority), authority, now())
          // Refuse before any preparation is stored: the runtime may not substitute another model.
          if (!requestedLeadMatches(authority, selected)) throw new Error(REQUESTED_MODEL_MISMATCH)
          // Nor another payer: the disclosed funding must be the one the person asked for.
          if (!requestedPayerMatches(authority, selected.fundingSource))
            throw new Error(REQUESTED_PAYER_MISMATCH)
          const { fundingSource: _disclosed, ...pin } = selected
          await store.prepare(scope, pin)
        },
        held
      )
    },
    async dispatch(scope: LeadRuntimeScope) {
      const authority = await store.authorize(scope, 'effect')
      const held = holdAuthority(scope, 'effect', authority)
      if (!adapter) return projection(scope, 'ADMISSION_SERVICE_UNAVAILABLE', held)
      if (!options.authorizeConfirmedStart)
        return projection(scope, 'FUNDING_CONFIRMATION_REQUIRED', held)
      const prior = await storedRecord(scope, 'effect', held)
      if (
        !prior?.executionId ||
        !prior.attemptId ||
        !prior.selectionRef ||
        !prior.selectionRevision ||
        !prior.preparationRef ||
        !prior.preparationExpiresAt
      )
        return projection(scope, 'FUNDING_CONFIRMATION_REQUIRED', held)
      return guarded(
        scope,
        async () => {
          const accepted = prepared(
            {
              workspaceId: authority.controlPlaneWorkspaceId,
              intentId: authority.intentId,
              executionId: prior.executionId!,
              attemptId: prior.attemptId!,
              selectionRef: prior.selectionRef!,
              selectionRevision: prior.selectionRevision!,
              preparationRef: prior.preparationRef!,
              expiresAt: prior.preparationExpiresAt!,
            },
            authority,
            now()
          )
          if (!requestedLeadMatches(authority, accepted)) throw new Error(REQUESTED_MODEL_MISMATCH)
          const pin = prepared(
            await options.authorizeConfirmedStart!(authority, accepted),
            authority,
            now()
          )
          for (const key of [
            'workspaceId',
            'intentId',
            'executionId',
            'attemptId',
            'selectionRef',
            'selectionRevision',
            'preparationRef',
            'expiresAt',
          ] as const)
            if (pin[key] !== accepted[key]) throw new Error('RUNTIME_RESPONSE_INVALID')
          await store.pending(scope, pin)
          const value = await adapter.dispatch(authority, `lead-turn:${scope.intentId}`, pin)
          const bound = binding(value, scope.intentId, await storedRecord(scope, 'effect', held))
          if (bound.executionId !== pin.executionId || bound.attemptId !== pin.attemptId)
            throw new Error('RUNTIME_RESPONSE_INVALID')
          await observation(scope, value, held)
        },
        held
      )
    },
    status: async (scope: LeadRuntimeScope) => (await statusRead(scope)).status,
    /**
     * `status` for a turn whose authority and stored row the caller already read for `read` in this
     * request (the seed). The runtime does not read them again: a poll with nothing to record costs
     * only the caller's read, and one that records the machine's answer projects the row the store
     * returned. `fresh` is false when the answer was read again (after a publication attempt or a
     * failure), so the caller's other reads of the turn may be stale.
     */
    statusFromSeed: (scope: LeadRuntimeScope, seed: LeadRuntimeStatusSeed) =>
      statusRead(scope, seed),
    async cancel(scope: LeadRuntimeScope) {
      const authority = await store.authorize(scope, 'cancel')
      const held = holdAuthority(scope, 'cancel', authority)
      const prior = await storedRecord(scope, 'cancel', held)
      if (!adapter) return projection(scope, 'ADMISSION_SERVICE_UNAVAILABLE', held)
      if (!prior?.dispatchId) return projection(scope, 'RUNTIME_UNAVAILABLE', held)
      return guarded(
        scope,
        async () => {
          await store.cancelRequested(scope)
          // The first request's instant is stored once; later retries read the same value.
          const requested = (await storedRecord(scope, 'cancel', held))?.cancelRequestedAt
          await observation(
            scope,
            await adapter.cancel(
              authority,
              prior.dispatchId!,
              `lead-cancel:${prior.dispatchId}`,
              requested
            ),
            held
          )
        },
        held
      )
    },
    async children(
      scope: LeadRuntimeScope,
      query: ApiLeadTurnChildrenQuery = {}
    ): Promise<ApiLeadTurnChildrenResponse> {
      const page = leadTurnChildrenQuery(query)
      const authority = await store.authorize(scope, 'read')
      const prior = await store.read(scope)
      const unavailable = async (
        reasonCode: Extract<
          ApiLeadTurnChildrenResponse['childObservations'],
          { availability: 'unavailable' }
        >['reasonCode']
      ): Promise<ApiLeadTurnChildrenResponse> => ({
        leadTurn: await projection(scope),
        childObservations: { availability: 'unavailable', reasonCode },
      })
      if (!prior?.dispatchId) return unavailable('NOT_DISPATCHED')
      if (!adapter?.children) return unavailable('ADMISSION_SERVICE_UNAVAILABLE')
      let value: unknown
      try {
        value = await adapter.children(authority, prior.dispatchId, page)
      } catch {
        return unavailable('RUNTIME_UNAVAILABLE')
      }
      try {
        const result = projectLeadTurnChildrenPage(value, page)
        binding(result.binding, authority.intentId, prior)
        // Recheck canonical authority and the retained lineage after the awaited CP read.
        const leadTurn = await projection(scope)
        const current = await store.authorize(scope, 'read')
        if (
          current.controlPlaneWorkspaceId !== authority.controlPlaneWorkspaceId ||
          current.messageId !== authority.messageId ||
          current.originalActorRef !== authority.originalActorRef
        )
          throw new Error('RUNTIME_RESPONSE_INVALID')
        binding(result.binding, scope.intentId, leadTurn)
        if (
          ['dispatchId', 'executionId', 'attemptId', 'runtimeSessionId'].some(
            (key) => Reflect.get(leadTurn, key) !== Reflect.get(prior, key)
          )
        )
          throw new Error('RUNTIME_RESPONSE_INVALID')
        return { leadTurn, childObservations: { availability: 'available', ...result.page } }
      } catch {
        return unavailable('RUNTIME_RESPONSE_INVALID')
      }
    },
    async childCancel(
      scope: LeadRuntimeScope,
      delegationId: string
    ): Promise<ApiLeadTurnChildCancelResponse> {
      if (!cpId('dlg', delegationId)) throw new Error('Invalid child delegation')
      const authority = await store.authorize(scope, 'cancel')
      const held = holdAuthority(scope, 'cancel', authority)
      const prior = await storedRecord(scope, 'cancel', held)
      const unavailable = async (
        reasonCode: Extract<
          ApiLeadTurnChildCancelResponse['childCancel'],
          { availability: 'unavailable' }
        >['reasonCode']
      ): Promise<ApiLeadTurnChildCancelResponse> => ({
        leadTurn: await projection(scope, undefined, held),
        childCancel: { availability: 'unavailable', reasonCode },
      })
      if (!prior?.dispatchId) return unavailable('NOT_DISPATCHED')
      if (!adapter?.childCancel) return unavailable('ADMISSION_SERVICE_UNAVAILABLE')
      let value: unknown
      try {
        value = await adapter.childCancel(
          authority,
          prior.dispatchId,
          delegationId,
          now().toISOString()
        )
      } catch {
        // CP may have retained the cancel intent before the failure; never report it as not sent.
        return unavailable('OUTCOME_UNKNOWN')
      }
      try {
        const result = projectLeadTurnChildCancel(value, delegationId)
        binding(result.binding, authority.intentId, prior)
        checkedHeld(scope, held)
        return {
          leadTurn: await projection(scope, undefined, held),
          childCancel: {
            availability: 'available',
            child: result.child,
            attributed: result.attributed,
          },
        }
      } catch {
        return unavailable('RUNTIME_RESPONSE_INVALID')
      }
    },
    async childTarget(
      scope: LeadRuntimeScope,
      delegationId: string
    ): Promise<ApiLeadTurnChildTargetResponse> {
      if (!cpId('dlg', delegationId)) throw new Error('Invalid child delegation')
      const authority = structuredClone(await store.authorize(scope, 'read'))
      const prior = structuredClone(await store.read(scope))
      const unavailable = async (
        reasonCode: Extract<
          ApiLeadTurnChildTargetResponse['childTarget'],
          { availability: 'unavailable' }
        >['reasonCode']
      ): Promise<ApiLeadTurnChildTargetResponse> => ({
        leadTurn: await projection(scope),
        childTarget: { availability: 'unavailable', reasonCode },
      })
      if (!prior?.dispatchId) return unavailable('NOT_DISPATCHED')
      if (!adapter?.childTarget) return unavailable('ADMISSION_SERVICE_UNAVAILABLE')
      let value: unknown
      try {
        value = await adapter.childTarget(authority, prior.dispatchId, delegationId)
      } catch {
        return unavailable('RUNTIME_UNAVAILABLE')
      }
      try {
        const parent = binding(value, authority.intentId, prior)
        if (
          !record(value) ||
          !record(value.child) ||
          value.child.delegationId !== delegationId ||
          !cpId('exe', value.child.childExecutionId) ||
          value.child.childExecutionId === parent.executionId ||
          (value.child.childAttemptId !== undefined &&
            (!cpId('att', value.child.childAttemptId) ||
              value.child.childAttemptId === parent.attemptId))
        )
          throw new Error('RUNTIME_RESPONSE_INVALID')
        let childTarget: ApiLeadTurnChildTargetResponse['childTarget']
        if (value.target === null) {
          if (
            !['NOT_STARTED', 'NOT_CONFIGURED', 'UNAVAILABLE'].includes(
              value.unavailableReason as string
            )
          )
            throw new Error('RUNTIME_RESPONSE_INVALID')
          childTarget = {
            availability: 'unavailable',
            reasonCode: value.unavailableReason as 'NOT_STARTED' | 'NOT_CONFIGURED' | 'UNAVAILABLE',
          }
        } else {
          const target = value.target
          if (
            !record(target) ||
            target.source !== 'control_plane_reported' ||
            !cpId('att', value.child.childAttemptId) ||
            !cpId('rtc', target.runtimeConnectionId) ||
            !cpId('ses', target.nativeSessionId) ||
            !cpId('tsk', target.nativeTaskId) ||
            !isState(target.nativeState) ||
            typeof target.observedAt !== 'string' ||
            !Number.isFinite(Date.parse(target.observedAt)) ||
            Object.keys(target).some(
              (key) =>
                ![
                  'source',
                  'runtimeConnectionId',
                  'nativeSessionId',
                  'nativeTaskId',
                  'nativeState',
                  'observedAt',
                  'observedGeneration',
                ].includes(key)
            ) ||
            (target.observedGeneration !== undefined &&
              (!record(target.observedGeneration) ||
                target.observedGeneration.attemptId !== value.child.childAttemptId)) ||
            value.unavailableReason !== undefined
          )
            throw new Error('RUNTIME_RESPONSE_INVALID')
          // Deliberately omit native inference generations: they are not Adea RuntimeSession
          // generations. Neither the target nor a canonical child state grants native control.
          childTarget = {
            availability: 'available',
            delegationId,
            childExecutionId: value.child.childExecutionId as string,
            childAttemptId: value.child.childAttemptId as string,
            target: {
              source: 'control_plane_reported',
              runtimeConnectionId: target.runtimeConnectionId as string,
              nativeSessionId: target.nativeSessionId as string,
              nativeTaskId: target.nativeTaskId as string,
              nativeState: target.nativeState,
              observedAt: target.observedAt,
            },
          }
        }
        // The enclosing canonical binding was checked above. Historical session IDs never
        // become Adea RuntimeSession IDs or host generations, even when status is available.
        let childRemoteSession: ApiLeadTurnChildTargetResponse['childRemoteSession']
        const reference = value.remoteSessionReference
        const reason = value.remoteSessionReferenceUnavailableReason
        if (reference === undefined) {
          if (reason !== undefined) throw new Error('RUNTIME_RESPONSE_INVALID')
        } else if (reference === null) {
          if (!['NOT_STARTED', 'NOT_CONFIGURED', 'UNAVAILABLE'].includes(reason as string))
            throw new Error('RUNTIME_RESPONSE_INVALID')
          childRemoteSession = {
            availability: 'unavailable',
            reasonCode: reason as 'NOT_STARTED' | 'NOT_CONFIGURED' | 'UNAVAILABLE',
          }
        } else {
          if (
            !record(reference) ||
            reason !== undefined ||
            reference.schemaVersion !== 'pi-child-remote-session-reference/v1' ||
            reference.source !== 'control_plane_reported' ||
            reference.basis !== 'retained_native_attribution' ||
            reference.permission !== 'none' ||
            reference.history !== 'adapter_journal_only' ||
            reference.attachment !== 'unavailable' ||
            !cpId('rtc', reference.runtimeConnectionId) ||
            !cpId('ses', reference.nativeSessionId) ||
            !cpId('att', value.child.childAttemptId) ||
            Object.keys(reference).some(
              (key) =>
                ![
                  'schemaVersion',
                  'source',
                  'basis',
                  'runtimeConnectionId',
                  'nativeSessionId',
                  'permission',
                  'history',
                  'attachment',
                ].includes(key)
            ) ||
            (childTarget.availability === 'available' &&
              (reference.runtimeConnectionId !== childTarget.target.runtimeConnectionId ||
                reference.nativeSessionId !== childTarget.target.nativeSessionId))
          )
            throw new Error('RUNTIME_RESPONSE_INVALID')
          childRemoteSession = {
            availability: 'available',
            delegationId,
            childExecutionId: value.child.childExecutionId as string,
            childAttemptId: value.child.childAttemptId as string,
            reference: {
              schemaVersion: 'pi-child-remote-session-reference/v1',
              source: 'control_plane_reported',
              basis: 'retained_native_attribution',
              runtimeConnectionId: reference.runtimeConnectionId as string,
              nativeSessionId: reference.nativeSessionId as string,
              permission: 'none',
              history: 'adapter_journal_only',
              attachment: 'unavailable',
            },
          }
        }
        let childRemoteOwner: ApiLeadTurnChildTargetResponse['childRemoteOwner']
        const owner = value.remoteOwnerObservation
        const ownerReason = value.remoteOwnerObservationUnavailableReason
        if (owner === undefined) {
          if (ownerReason !== undefined) throw new Error('RUNTIME_RESPONSE_INVALID')
        } else if (owner === null) {
          if (!['NOT_STARTED', 'NOT_CONFIGURED', 'UNAVAILABLE'].includes(ownerReason as string))
            throw new Error('RUNTIME_RESPONSE_INVALID')
        } else {
          if (
            !record(owner) ||
            ownerReason !== undefined ||
            owner.schemaVersion !== 'pi-child-owner-observation/v1' ||
            owner.permission !== 'none' ||
            !cpId('rtc', owner.runtimeConnectionId) ||
            !cpId('ses', owner.nativeSessionId) ||
            typeof owner.ownerInstanceId !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(
              owner.ownerInstanceId
            ) ||
            !cpId('att', value.child.childAttemptId) ||
            Object.keys(owner).some(
              (key) =>
                ![
                  'schemaVersion',
                  'runtimeConnectionId',
                  'nativeSessionId',
                  'ownerInstanceId',
                  'permission',
                ].includes(key)
            ) ||
            (childTarget.availability === 'available' &&
              (owner.runtimeConnectionId !== childTarget.target.runtimeConnectionId ||
                owner.nativeSessionId !== childTarget.target.nativeSessionId)) ||
            (childRemoteSession?.availability === 'available' &&
              (owner.runtimeConnectionId !== childRemoteSession.reference.runtimeConnectionId ||
                owner.nativeSessionId !== childRemoteSession.reference.nativeSessionId))
          )
            throw new Error('RUNTIME_RESPONSE_INVALID')
          childRemoteOwner = {
            delegationId,
            childExecutionId: value.child.childExecutionId as string,
            childAttemptId: value.child.childAttemptId as string,
            runtimeConnectionId: owner.runtimeConnectionId as string,
            nativeSessionId: owner.nativeSessionId as string,
            ownerInstanceId: owner.ownerInstanceId,
            permission: 'none',
          }
        }
        const leadTurn = await projection(scope)
        const current = await store.authorize(scope, 'read')
        if (
          authority.intentId !== scope.intentId ||
          current.intentId !== authority.intentId ||
          current.workspaceId !== authority.workspaceId ||
          current.controlPlaneWorkspaceId !== authority.controlPlaneWorkspaceId ||
          current.messageId !== authority.messageId ||
          current.originalActorRef !== authority.originalActorRef
        )
          throw new Error('RUNTIME_RESPONSE_INVALID')
        binding(value, scope.intentId, leadTurn)
        if (
          ['dispatchId', 'executionId', 'attemptId', 'runtimeSessionId'].some(
            (key) => Reflect.get(leadTurn, key) !== Reflect.get(prior, key)
          )
        )
          throw new Error('RUNTIME_RESPONSE_INVALID')
        return {
          leadTurn,
          childTarget,
          ...(childRemoteSession ? { childRemoteSession } : {}),
          ...(childRemoteOwner ? { childRemoteOwner } : {}),
        }
      } catch {
        return unavailable('RUNTIME_RESPONSE_INVALID')
      }
    },
    async progress(
      scope: LeadRuntimeScope,
      afterSequence = 0
    ): Promise<ApiLeadTurnProgressResponse> {
      if (!Number.isSafeInteger(afterSequence) || afterSequence < 0)
        throw new Error('Invalid lead progress cursor')
      const authority = await store.authorize(scope, 'read')
      const prior = await store.read(scope)
      if (!adapter || !prior?.dispatchId)
        return { leadTurn: await projection(scope), events: [], nextSequence: afterSequence }
      try {
        const value = await adapter.progress(authority, prior.dispatchId, afterSequence)
        binding(value, scope.intentId, prior)
        if (
          !record(value) ||
          !Array.isArray(value.events) ||
          value.events.length > 256 ||
          !Number.isSafeInteger(value.nextSequence) ||
          (value.nextSequence as number) < afterSequence
        )
          throw new Error('RUNTIME_RESPONSE_INVALID')
        let sequence = afterSequence
        const events = value.events.map((event) => {
          if (
            !record(event) ||
            !Number.isSafeInteger(event.sequence) ||
            (event.sequence as number) <= sequence ||
            typeof event.occurredAt !== 'string' ||
            !Number.isFinite(Date.parse(event.occurredAt)) ||
            !['status', 'output', 'interaction', 'usage', 'artifact'].includes(event.type as string)
          )
            throw new Error('RUNTIME_RESPONSE_INVALID')
          sequence = event.sequence as number
          return {
            sequence,
            occurredAt: event.occurredAt,
            type: event.type as 'status' | 'output' | 'interaction' | 'usage' | 'artifact',
            ...(event.type === 'status' && record(event.data) && isState(event.data.state)
              ? {
                  state: event.data.state,
                  // An undecided run says why it stopped, as one word from the fixed list only.
                  ...(event.data.state === 'unknown' && isUnknownCause(event.data.causeCode)
                    ? { causeCode: event.data.causeCode }
                    : {}),
                }
              : {}),
          }
        })
        if (value.nextSequence !== sequence) throw new Error('RUNTIME_RESPONSE_INVALID')
        return { leadTurn: await projection(scope), events, nextSequence: sequence }
      } catch {
        return {
          leadTurn: await projection(scope, 'RUNTIME_RESPONSE_INVALID'),
          events: [],
          nextSequence: afterSequence,
        }
      }
    },
  }
}
