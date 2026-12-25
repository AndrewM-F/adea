import type { ApiModelFundingSource } from './model-connections.js'

/**
 * The payer a person picked before the turn, by funding source. A constraint on prepare, never
 * funding authority: a preparation whose disclosed funding differs is refused with
 * `REQUESTED_PAYER_MISMATCH`, and the exact payer is still reviewed and confirmed before start.
 */
export type ApiRequestedPayer = Readonly<{ fundingSource: ApiModelFundingSource }>
/** Requested immutable metadata refs; never accepted execution or funding authority. */
export type ApiRequestedRoleModelSelections = Readonly<{
  lead?: Readonly<{ selectionRef: string; selectionRevision: number }>
  child?: Readonly<{ selectionRef: string; selectionRevision: number }>
}>
/** Structured handoff target retained on the admission intent: the exact direct
 *  session this turn coordinates, the server-verified task authority, and the
 *  generation observed at admission. Absent for legacy targetless admissions. */
export type ApiHandoffTarget = Readonly<{
  runtimeSessionId: string
  taskId?: string
  observedGeneration: number
}>

/** Product projection; runtime state is observed, never inferred from Message persistence. */
export type LeadTurnRuntimeState =
  | 'starting'
  | 'running'
  | 'awaiting_input'
  | 'cancelling'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'timed_out'
  | 'unknown'
export type LeadTurnReasonCode =
  | 'ADMISSION_SERVICE_UNAVAILABLE'
  | 'AUTHORITY_CHANGED'
  | 'RUNTIME_UNAVAILABLE'
  | 'RUNTIME_RESPONSE_INVALID'
  | 'PUBLICATION_WITHHELD'
  | 'FUNDING_CONFIRMATION_REQUIRED'
  | 'REQUESTED_MODEL_MISMATCH'
  | 'REQUESTED_PAYER_MISMATCH'
  | 'MODEL_NOT_READY'
  /**
   * This computer's Pi host refused the turn: its ceiling would pass the spend cap. Nothing ran,
   * unless the turn is `failed`: then the run reached the cap part way.
   */
  | 'SPEND_CAP_REACHED'
  /** A follow-up waits on its machine for its conversation's earlier turn to finish. Nothing ran. */
  | 'CONVERSATION_BUSY'
  /**
   * The machine can never serve this turn again: its Pi host's lead profile or runtime changed
   * since the turn started (an upgrade). The turn is `failed`, and nothing in it can be answered.
   */
  | 'RUNTIME_CHANGED'
  /** The machine's host ended during the run (the app closed or crashed). The turn is `failed`. */
  | 'RUN_INTERRUPTED'
  /** The model provider refused, dropped or never answered the run's request. The turn is `failed`. */
  | 'PROVIDER_UNREACHABLE'
  /** The model provider kept refusing the run's request for now (too many). The turn is `failed`. */
  | 'PROVIDER_BUSY'
/** What the accepted lead plan holds back for child executions. Absent means not disclosed. */
export type ApiLeadChildAllowance =
  | Readonly<{
      state: 'stated'
      executionPlanDigest: string
      currency: 'USD'
      maximumMicrounits: number
      maximumTokens: number
    }>
  | Readonly<{ state: 'not_stated'; executionPlanDigest: string }>
export type ApiLeadTurnStatus = Readonly<{
  schemaVersion: 'adea-lead-turn/v1'
  intentId: string
  /** The id the turn runs under on its machine: what its sealed answer and events are bound to. */
  messageId: string
  /** The message that asked, when it is not `messageId`: a group's Agent other than its lead. */
  triggerMessageId?: string
  state: 'blocked' | 'prepared' | 'dispatch_pending' | LeadTurnRuntimeState
  availability: 'available' | 'unavailable'
  reasonCode?: LeadTurnReasonCode
  /** With `MODEL_NOT_READY`: the bounded readiness reason of the last refused check, never provider text. */
  readinessReason?: string
  dispatchId?: string
  executionId?: string
  attemptId?: string
  /** Present only after the trusted prepare persisted the exact selection and disclosure reference. */
  selectionRef?: string
  selectionRevision?: number
  preparationRef?: string
  preparationExpiresAt?: string
  /** Present only for a preparation the control plane disclosed a child allowance for. */
  childAllowance?: ApiLeadChildAllowance
  /** Reference to the canonical runtime session, not a second session record. */
  runtimeSessionId?: string
  /**
   * The machine that runs this turn, as its relay device id. Bound by the machine's signed prepare
   * answer and never changed: retrying elsewhere is a new turn the person starts.
   */
  runtimeNodeRefId?: string
  /** Exact admission target retained on the intent; absent for legacy admissions. */
  handoffTarget?: ApiHandoffTarget
  /** Control-plane-reported execution observation (session + task) attached
   *  by display reads when a live lookup returned one. Execution location
   *  from control-plane records — never target authority, and never
   *  carrying a generation. Absent when unobserved, unreachable, or
   *  unconfigured. */
  observedTarget?: Readonly<{
    sessionId: string
    taskId: string
  }>
  observedAt?: string
  cancelRequestedAt?: string
  publishedMessageId?: string
  /** An attested, retained final refusal of this turn's publication. */
  childPublicationRefusals?: readonly Readonly<{
    delegationId: string
    code: 'PI_CHILD_PUBLICATION_REFUSED'
    reasonCode: string
    refusalId: string
    refusedAt?: string
  }>[]
  publicationRefusal?: Readonly<{
    code: 'PI_LEAD_PUBLICATION_REFUSED'
    reasonCode: string
    refusalId: string
    refusedAt?: string
  }>
}>
/**
 * Where a turn's prepare waits when its machine is offline, as this browser keeps it: queued until
 * `expiresAt` for that machine only, or expired with nothing run. Absent when nothing waits.
 * `reason: 'conversation'` is a follow-up waiting, on its machine, for the conversation's earlier
 * turn to finish: it prepares then, with that answer in its prompt.
 */
export type ApiLeadTurnMachineQueue =
  | Readonly<{ state: 'queued'; expiresAt: string; reason?: 'machine' | 'conversation' }>
  | Readonly<{ state: 'expired' }>
export type ApiLeadTurnResponse = Readonly<{
  leadTurn: ApiLeadTurnStatus
  machineQueue?: ApiLeadTurnMachineQueue
  /**
   * The code the machine refused this step with, when the turn was left unprepared for a reason
   * Adea records only as "runtime unavailable" (an upper-case code such as `PI_LEAD_UNAVAILABLE`).
   * Set by the session that relayed the refusal, never stored: a later read does not repeat it.
   */
  machineRefusal?: string
}>
export type ApiChannelLeadTurnResponse = Readonly<{ leadTurn: ApiLeadTurnStatus | null }>
/** A channel's most recent lead turns, newest first. */
export type ApiChannelLeadTurnsResponse = Readonly<{ leadTurns: readonly ApiLeadTurnStatus[] }>
/** A conversation's latest lead turn that is dispatched and waits on the reader. */
export type ApiAwaitingLeadTurn = Readonly<{
  channelId: string
  intentId: string
  messageId: string
  dispatchId: string
}>
/**
 * The lead turns across a workspace that wait on the reader, at most one per conversation and 20
 * in all, most recently active conversations first.
 */
export type ApiAwaitingLeadTurnsResponse = Readonly<{ leadTurns: readonly ApiAwaitingLeadTurn[] }>
/** One read of everything an open Tasks view follows. */
export type ApiFollowedLeadTurnsResponse = Readonly<{
  /** The active turns (`getActiveLeadTurns`), each with the state it is in. */
  leadTurns: readonly (ApiAwaitingLeadTurn & Readonly<{ state: LeadTurnRuntimeState }>)[]
  /** Each followed conversation's latest turn, null where it has none; a refused one is left out. */
  latest: readonly Readonly<{
    channelId: string
    turn: Readonly<{ intentId: string; state: LeadTurnRuntimeState }> | null
  }>[]
}>
/**
 * Why the machine left a run `unknown` (undecided), as one word from the Control Plane's fixed
 * list. Never error text. `provider_error` means the model provider could not be reached or its
 * request failed.
 */
export type LeadTurnUnknownCause =
  | 'sqlite_busy'
  | 'sqlite_error'
  | 'admission_changed'
  | 'clock_regressed'
  | 'provider_error'
  | 'model_unanswered'
  | 'aborted'
  | 'other'
export type ApiLeadTurnProgress = Readonly<{
  sequence: number
  occurredAt: string
  type: 'status' | 'output' | 'interaction' | 'usage' | 'artifact'
  state?: LeadTurnRuntimeState
  /** With an `unknown` status: why the run stopped, when the machine said. */
  causeCode?: LeadTurnUnknownCause
}>
export type ApiLeadTurnProgressResponse = ApiLeadTurnResponse &
  Readonly<{
    events: readonly ApiLeadTurnProgress[]
    nextSequence: number
  }>

/** Read-only child observations; these references grant no action or artifact access. */
export type ApiLeadTurnChild = Readonly<{
  delegationId: string
  childExecutionId: string
  childAttemptId?: string
  /** The child attempt's own RuntimeSession on its machine, which Dev opens; absent until it starts. */
  runtimeSessionId?: string
  role: string
  /** The job's short title, when the runtime gives one; the role names it otherwise. */
  title?: string
  state:
    | 'requested'
    | 'dispatched'
    | 'running'
    | 'awaiting_input'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'manual_intervention'
  awaitingInput: boolean
  stopRequested: boolean
  acceptedAt: string
  updatedAt: string
  revision: number
  outcome?: Readonly<{
    state: 'completed' | 'failed' | 'cancelled'
    resultRef?: string
    failureCode?: string
    publication: Readonly<{
      status: 'pending' | 'published'
      resolution?: 'continue_parent' | 'manual_intervention' | 'fail_parent'
    }>
  }>
}>
export type ApiLeadTurnChildrenCursor = Readonly<{ acceptedAt: string; delegationId: string }>
export type ApiLeadTurnChildrenQuery = Readonly<{
  limit?: number
  after?: ApiLeadTurnChildrenCursor
}>
export type ApiLeadTurnChildrenPage = Readonly<{
  children: readonly ApiLeadTurnChild[]
  totalChildren: number
  complete: boolean
  next?: ApiLeadTurnChildrenCursor
}>
/** Unavailable reads carry no empty set, count, or completion claim. Pages are per-read snapshots. */
export type ApiLeadTurnChildrenResponse = Readonly<{
  leadTurn: ApiLeadTurnStatus
  childObservations:
    | (ApiLeadTurnChildrenPage & Readonly<{ availability: 'available' }>)
    | Readonly<{
        availability: 'unavailable'
        reasonCode:
          | 'NOT_DISPATCHED'
          | 'ADMISSION_SERVICE_UNAVAILABLE'
          | 'RUNTIME_UNAVAILABLE'
          | 'RUNTIME_RESPONSE_INVALID'
      }>
}>

/**
 * One child after a direct cancel. `attributed` is true when this command owns the cancellation;
 * false when the child had already ended or another command or a parent cascade owns it. The lead
 * and every sibling keep running. `OUTCOME_UNKNOWN` means the request may have taken effect: read
 * the children before asking again.
 */
export type ApiLeadTurnChildCancelResponse = Readonly<{
  leadTurn: ApiLeadTurnStatus
  childCancel:
    | Readonly<{ availability: 'available'; child: ApiLeadTurnChild; attributed: boolean }>
    | Readonly<{
        availability: 'unavailable'
        reasonCode:
          | 'NOT_DISPATCHED'
          | 'ADMISSION_SERVICE_UNAVAILABLE'
          | 'OUTCOME_UNKNOWN'
          | 'RUNTIME_RESPONSE_INVALID'
      }>
}>

/** Sampled control-plane metadata; never a RuntimeSession adoption or cancellation grant. */
export type ApiLeadTurnChildNativeTarget = Readonly<{
  source: 'control_plane_reported'
  runtimeConnectionId: string
  nativeSessionId: string
  nativeTaskId: string
  nativeState: LeadTurnRuntimeState
  observedAt: string
}>
/** Historical correlation metadata only; never transcript, attachment or control authority. */
export type ApiLeadTurnChildRemoteSessionReference = Readonly<{
  schemaVersion: 'pi-child-remote-session-reference/v1'
  source: 'control_plane_reported'
  basis: 'retained_native_attribution'
  runtimeConnectionId: string
  nativeSessionId: string
  permission: 'none'
  history: 'adapter_journal_only'
  attachment: 'unavailable'
}>
export type ApiLeadTurnChildRemoteSession =
  | Readonly<{
      availability: 'available'
      delegationId: string
      childExecutionId: string
      childAttemptId: string
      reference: ApiLeadTurnChildRemoteSessionReference
    }>
  | Readonly<{
      availability: 'unavailable'
      reasonCode:
        | 'NOT_DISPATCHED'
        | 'ADMISSION_SERVICE_UNAVAILABLE'
        | 'RUNTIME_UNAVAILABLE'
        | 'RUNTIME_RESPONSE_INVALID'
        | 'NOT_STARTED'
        | 'NOT_CONFIGURED'
        | 'UNAVAILABLE'
    }>
export type ApiLeadTurnChildTargetResponse = Readonly<{
  /** Omitted when the installed SDK or producer did not disclose this negotiated read. */
  childRemoteSession?: ApiLeadTurnChildRemoteSession
  /** Fresh CP owner observation; it conveys no native control or transcript permission. */
  childRemoteOwner?: Readonly<{
    delegationId: string
    childExecutionId: string
    childAttemptId: string
    runtimeConnectionId: string
    nativeSessionId: string
    ownerInstanceId: string
    permission: 'none'
  }>
  leadTurn: ApiLeadTurnStatus
  childTarget:
    | Readonly<{
        availability: 'available'
        delegationId: string
        childExecutionId: string
        childAttemptId: string
        target: ApiLeadTurnChildNativeTarget
      }>
    | Readonly<{
        availability: 'unavailable'
        reasonCode:
          | 'NOT_DISPATCHED'
          | 'ADMISSION_SERVICE_UNAVAILABLE'
          | 'RUNTIME_UNAVAILABLE'
          | 'RUNTIME_RESPONSE_INVALID'
          | 'NOT_STARTED'
          | 'NOT_CONFIGURED'
          | 'UNAVAILABLE'
      }>
}>
