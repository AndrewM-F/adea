// Workspace-lead handoff supply (#1177): resolves the designated workspace
// chief-of-staff, the lead's exactly-one active task-less direct channel,
// and that channel's retained turn for one exact direct session — through
// existing canonical services only (getWorkspaceLead, listChannels,
// getChannelLeadTurn, cancelLeadTurn on AgentHqApiClient), then maps the
// observed facts onto the handoff supply.
//
// Binding is exact, never task-wide: admission opens on the lead's direct
// channel and retains the structured target (session, server-checked task visibility,
// observed generation) on the intent. Reads are target-scoped, so another
// session sharing the task — or a newer turn for it — can never display as
// this session's coordinator. A session without a task id costs zero reads
// and attaches; several lead channels fail closed instead of picking one.
import { ApiClientError, type AgentHqApiClient } from '@adea-ai/api-client'
import type { HandoffLeadAgent, HandoffLeadTurn } from '@adea-ai/dev-view/chat'
import { HandoffOutcomeUnknownError } from '@adea-ai/dev-view/chat/model'

/** The structural client surface this resolver needs. Satisfied by the
 *  real AgentHqApiClient and by fixture fakes in tests. */
export type LeadHandoffPort = Pick<
  AgentHqApiClient,
  'getWorkspaceLead' | 'listChannels' | 'getChannelLeadTurn' | 'cancelLeadTurn' | 'createMessage'
>

type MutableHandoffLeadTurn = { -readonly [K in keyof HandoffLeadTurn]: HandoffLeadTurn[K] }

type LeadHandoffUnresolvedReason =
  | 'no-link'
  | 'no-lead'
  | 'lead-unavailable'
  | 'no-channel'
  | 'ambiguous-channels'
  | 'request-failed'

export type LeadHandoffResolution =
  | Readonly<{
      status: 'unresolved'
      reason: LeadHandoffUnresolvedReason
      /** The designated lead when roster resolution succeeded. */
      leadAgent?: HandoffLeadAgent
    }>
  | Readonly<{
      status: 'resolved'
      leadAgent: HandoffLeadAgent
      /** The exactly-one linked channel; present even with no turn yet. */
      channelId: string
      leadTurn?: HandoffLeadTurn
    }>

/** Lead-turn states that accept cancellation, mirroring the canonical
 *  workspace-ui leadTurnCanCancel rule. */
export function leadTurnCanCancel(state: string): boolean {
  switch (state) {
    case 'starting':
    case 'running':
    case 'awaiting_input':
    case 'cancelling':
    case 'unknown':
      return true
    default:
      return false
  }
}

/** Apply the canonical cancellation receipt without dropping the intent's target binding. */
export function applyLeadTurnCancelReceipt(
  previous: HandoffLeadTurn,
  next: Awaited<ReturnType<AgentHqApiClient['cancelLeadTurn']>>['leadTurn']
): HandoffLeadTurn {
  const receipt = {} as MutableHandoffLeadTurn
  receipt.intentId = next.intentId
  receipt.agentId = previous.agentId
  const dispatchId = next.dispatchId
  if (dispatchId !== undefined) receipt.dispatchId = dispatchId
  const attemptId = next.attemptId
  if (attemptId !== undefined) receipt.attemptId = attemptId
  receipt.state = next.state as HandoffLeadTurn['state']
  receipt.canCancel = false
  const target = next.handoffTarget
  if (target !== undefined) receipt.handoffTarget = { ...target }
  return receipt
}

function toLeadAgent(input: {
  id: string
  isWorkspaceLead?: boolean
  lifecycleState: string
}): HandoffLeadAgent | undefined {
  if (input.isWorkspaceLead !== true || input.lifecycleState !== 'active') return undefined
  return { id: input.id, isWorkspaceLead: true, lifecycleState: 'active' }
}

/**
 * Monotonic ordering scope for overlapping async resolutions. Each new
 * resolution attempt (or invalidating mutation) begins an epoch; a
 * completion applies only while its epoch is still current. This is what
 * keeps a slow older read from overwriting a newer one for the same
 * session, and what drops superseded selections without session-id
 * round-trips. Shared by production and fixture hosts so the mounted
 * out-of-order regression exercises the real primitive.
 */
export function createOrderedScope(): {
  begin: () => number
  current: () => number
  isCurrent: (captured: number) => boolean
} {
  let epoch = 0
  return {
    begin: () => {
      epoch += 1
      return epoch
    },
    current: () => epoch,
    isCurrent: (captured: number) => captured === epoch,
  }
}

/**
 * Resolves the lead coordination facts linked to one exact direct session.
 * The session's cloud task id selects the channel: only an active lead
 * channel referencing that task can coordinate this session, and at most
 * one may. Every step reads a canonical service; every miss returns an
 * explicit reason instead of guessing. Callers fence late resolutions
 * with their own lifecycle guard — this function performs no caching,
 * polling, or retries.
 */
export async function resolveLeadHandoffSupply(
  port: LeadHandoffPort,
  workspaceId: string,
  sessionTaskId: string | undefined,
  sessionRef?: Readonly<{ runtimeSessionId: string }>
): Promise<LeadHandoffResolution> {
  if (!sessionTaskId || !sessionRef) return { status: 'unresolved', reason: 'no-link' }
  let lead: { id: string; isWorkspaceLead?: boolean; lifecycleState: string } | null
  try {
    lead = (await port.getWorkspaceLead(workspaceId)).lead
  } catch {
    return { status: 'unresolved', reason: 'request-failed' }
  }
  if (!lead) return { status: 'unresolved', reason: 'no-lead' }
  const leadAgent = toLeadAgent(lead)
  if (!leadAgent) return { status: 'unresolved', reason: 'lead-unavailable' }

  let channels: readonly {
    id: string
    kind: string
    agentId?: string
    taskId?: string
    lifecycleState: string
  }[]
  try {
    channels = await port.listChannels(workspaceId)
  } catch {
    return { status: 'unresolved', reason: 'request-failed', leadAgent }
  }
  // Admission opens only on the lead's task-less direct channel: task-scoped
  // channels cannot admit, so they can never coordinate either. Scan once,
  // without allocating a filtered copy, and fail closed at the second match.
  const leadId = leadAgent.id
  let linkedChannel: (typeof channels)[number] | undefined
  for (let index = 0, length = channels.length; index < length; index += 1) {
    const channel = channels[index]!
    if (channel.kind !== 'direct_agent' || channel.agentId !== leadId) continue
    const channelTaskId = channel.taskId
    if (channelTaskId !== undefined && channelTaskId !== null) continue
    if (channel.lifecycleState !== 'active') continue
    if (linkedChannel !== undefined)
      return { status: 'unresolved', reason: 'ambiguous-channels', leadAgent }
    linkedChannel = channel
  }
  if (linkedChannel === undefined) return { status: 'unresolved', reason: 'no-channel', leadAgent }
  const channelId = linkedChannel.id

  let turn: {
    intentId: string
    dispatchId?: string
    attemptId?: string
    state: string
    handoffTarget?: {
      runtimeSessionId: string
      taskId?: string
      observedGeneration: number
    }
    /** Runtime-validated execution binding, when the runtime observed one. */
    runtimeSessionId?: string
    /** Control-plane-reported execution observation, when a live display
     *  read returned one. Displayed for owner comparison only — never
     *  authority, never carrying a generation. */
    observedTarget?: {
      sessionId: string
      taskId: string
    }
  } | null
  const runtimeSessionId = sessionRef.runtimeSessionId
  try {
    turn = (await port.getChannelLeadTurn(workspaceId, channelId, runtimeSessionId)).leadTurn
  } catch {
    return { status: 'unresolved', reason: 'request-failed', leadAgent }
  }
  if (!turn) return { status: 'resolved', leadAgent, channelId }
  // Defense in depth: the read is already target-scoped server-side; a
  // mistargeted turn never becomes supply even if it arrives here.
  const target = turn.handoffTarget
  if (target === undefined || target === null) return { status: 'resolved', leadAgent, channelId }
  const targetRuntimeSessionId = target.runtimeSessionId
  if (targetRuntimeSessionId !== runtimeSessionId)
    return { status: 'resolved', leadAgent, channelId }
  const dispatchId = turn.dispatchId
  const attemptId = turn.attemptId
  const state = turn.state
  const executionRuntimeSessionId = turn.runtimeSessionId
  const observed = turn.observedTarget
  let observedTarget: { sessionId: string; taskId: string } | undefined
  if (observed !== undefined) {
    const sessionId = observed.sessionId
    if (typeof sessionId === 'string') {
      const taskId = observed.taskId
      if (typeof taskId === 'string') observedTarget = { sessionId, taskId }
    }
  }
  const targetTaskId = target.taskId
  const targetObservedGeneration = target.observedGeneration
  const handoffTarget = {
    runtimeSessionId: targetRuntimeSessionId,
  } as { runtimeSessionId: string; taskId?: string; observedGeneration: number }
  if (targetTaskId !== undefined) handoffTarget.taskId = targetTaskId
  handoffTarget.observedGeneration = targetObservedGeneration
  const leadTurn = {
    intentId: turn.intentId,
    agentId: leadId,
  } as MutableHandoffLeadTurn
  if (dispatchId !== undefined) leadTurn.dispatchId = dispatchId
  if (attemptId !== undefined) leadTurn.attemptId = attemptId
  leadTurn.state = state as HandoffLeadTurn['state']
  leadTurn.canCancel = leadTurnCanCancel(state)
  // Execution location, never authority: mapped through so the
  // derivation can name where the lead runs while refusing
  // coordination without an explicit target-bound observation.
  if (executionRuntimeSessionId !== undefined)
    leadTurn.executionRuntimeSessionId = executionRuntimeSessionId
  if (observedTarget !== undefined) leadTurn.observedTarget = observedTarget
  leadTurn.handoffTarget = handoffTarget
  return { status: 'resolved', leadAgent, channelId, leadTurn }
}

/**
 * Builds the explicit handoff request body: a human-readable admission
 * sentence naming the exact target session. The machine linkage lives in
 * the retained receipt plus the channel it posts to — never parsed out of
 * prose. The shape is fixed so retries reuse it byte-for-byte under a
 * stable idempotency key.
 */
export function buildHandoffRequestBody(runtimeSessionId: string): string {
  return `Requesting lead coordination for direct session ${runtimeSessionId}.`
}

export type LeadHandoffRequest = Readonly<{
  intentId: string
  messageId: string
  channelId: string
  handoffTarget: Readonly<{
    runtimeSessionId: string
    taskId?: string
    observedGeneration: number
  }>
}>

/**
 * Requests lead coordination through the canonical admission path: one
 * message with `leadTurn: true` plus the structured handoff target on the
 * linked direct channel, fenced by the server's channel-write, lead-turn,
 * and task-visibility authorization. The response receipt carries the
 * admitted intent with its retained target, and the target is checked to
 * match the request — a missing or mistargeted receipt is a failed
 * admission, never a silent success.
 *
 * No client-held request identity: every attempt mints a fresh
 * idempotency key, and unknown-outcome retries recover the canonically
 * retained intent server-side (same target and generation dedupes, a newer
 * retained generation rejects the stale request). Eviction and reload
 * cannot lose the binding because the binding never lived client-side.
 */
export async function requestLeadHandoff(
  port: LeadHandoffPort,
  input: Readonly<{
    workspaceId: string
    channelId: string
    runtimeSessionId: string
    taskId: string
    expectedGeneration: number
  }>
): Promise<LeadHandoffRequest> {
  const { workspaceId, channelId, runtimeSessionId, taskId, expectedGeneration } = input
  const response = await port.createMessage(workspaceId, channelId, {
    leadTurn: true,
    bodyText: buildHandoffRequestBody(runtimeSessionId),
    handoffTarget: { runtimeSessionId, taskId, expectedGeneration },
    idempotencyKey: crypto.randomUUID(),
  })
  const receipt = response.leadTurn
  const messageId = response.message?.id
  const target = receipt?.handoffTarget
  if (!receipt || !messageId || !target) throw new Error('Lead admission did not return an intent')
  const targetRuntimeSessionId = target.runtimeSessionId
  const targetTaskId = target.taskId
  const targetGeneration = target.observedGeneration
  if (
    targetRuntimeSessionId !== runtimeSessionId ||
    (targetTaskId ?? undefined) !== taskId ||
    targetGeneration !== expectedGeneration
  )
    throw new Error('Lead admission returned another target')
  const handoffTarget = {
    runtimeSessionId: targetRuntimeSessionId,
  } as { runtimeSessionId: string; taskId?: string; observedGeneration: number }
  if (targetTaskId !== undefined) handoffTarget.taskId = targetTaskId
  handoffTarget.observedGeneration = targetGeneration
  return {
    intentId: receipt.intentId,
    messageId,
    channelId,
    handoffTarget,
  }
}

const UNCERTAIN_STATUSES = new Set([408, 502, 503, 504])

/**
 * Whether a failure of an effectful request leaves its outcome unknown: the
 * request may have reached the server before the answer was lost. A network
 * failure (`fetch` rejects with a TypeError), an abort or timeout, and a
 * gateway or timeout status qualify. Any other answer from the server is a
 * definite outcome.
 */
export function isUncertainTransportFailure(error: unknown): boolean {
  if (error instanceof HandoffOutcomeUnknownError) return true
  if (error instanceof ApiClientError) return UNCERTAIN_STATUSES.has(error.status)
  if (error instanceof TypeError) return true
  return (
    typeof DOMException !== 'undefined' &&
    error instanceof DOMException &&
    (error.name === 'AbortError' || error.name === 'TimeoutError')
  )
}

/** A refusal because another tab or host changed the turn first; the surface re-reads. */
export function isHandoffConflictError(error: unknown): boolean {
  return error instanceof ApiClientError && error.status === 409
}

function messageOf(error: unknown): string {
  if (error instanceof Error) {
    const message = error.message
    if (message) return message
  }
  return 'connection lost'
}

/**
 * Runs the one effectful request of a handoff action (the admission post or
 * the lead-turn cancel). An uncertain transport failure becomes a
 * `HandoffOutcomeUnknownError`, so the surface asks for a status check
 * instead of a blind retry; every other failure passes through unchanged.
 * Reads before the effect stay outside, so their failures stay definite.
 */
export async function sendHandoffEffect<T>(effect: () => Promise<T>): Promise<T> {
  try {
    return await effect()
  } catch (error) {
    if (error instanceof HandoffOutcomeUnknownError || !isUncertainTransportFailure(error))
      throw error
    throw new HandoffOutcomeUnknownError(messageOf(error), { cause: error })
  }
}

/**
 * Reads after an effect the server already accepted. Any failure here leaves
 * the effect applied but unconfirmed, which is an unknown outcome, never a
 * plain failure.
 */
export async function confirmHandoffEffect<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read()
  } catch (error) {
    if (error instanceof HandoffOutcomeUnknownError) throw error
    throw new HandoffOutcomeUnknownError(`its status could not be read: ${messageOf(error)}`, {
      cause: error,
    })
  }
}
