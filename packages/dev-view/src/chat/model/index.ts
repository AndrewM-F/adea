import type {
  DevRuntimePage,
  HarnessRun,
  HarnessRunState,
  Project,
  RuntimeEvent,
  RuntimeSession,
  Scope,
} from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'
import {
  decodeRuntimeInteractionPayload,
  HARNESS_APPROVAL_ANSWER_COMMAND,
  HARNESS_QUESTION_ANSWER_COMMAND,
  type RuntimeQuestionAnswer,
} from '@adea-ai/types/dev-runtime-wire'
import { devProjectDisplayName, type DevRuntimeService } from '../../platform'

import { buildDevCommand } from '../../browser/command'
import {
  ChatRuntimeError,
  createBody,
  executeChatCommand,
  launchBody,
  makeChatUserInput,
  sessionResource,
} from './commands'
import { CHAT_EVENT_RETENTION_LIMIT } from './transcript'
import { beginInitialReply, bindInitialReply, refuseInitialReply } from './renderer-first-reply'
import type {
  ChatConversation,
  ChatConversationProjection,
  ChatConversationStatus,
  ChatProjectProjection,
  ConversationCreateInput,
  ConversationLaunchInput,
  ConversationModelOptions,
  ConversationRegistryInput,
  ChatDraftValue,
} from './types'
import { normalizeChatDraft } from '../draft'
import { eventIdentity, openRuntimeEventStream, type RuntimeEventStream } from './event-stream'
import type { FollowUpQueueSnapshot } from '@adea-ai/types/dev-runtime-follow-ups'
import {
  createFollowUpQueuePort,
  definitelyRefused,
  type FollowUpIdentity,
  type FollowUpQueuePort,
} from './follow-ups'
import { createSteerPort, type SteerPort } from './steer'
import { createCheckpointRestorePort, type CheckpointRestorePort } from './checkpoint-restore'
import { createAttachmentPort, type AttachmentPort } from './attachments'
import { conversationTitle } from './thread-title'
import {
  handoffStructuredRunToTerminal,
  launchContinuing,
  type TerminalHandoff,
} from './conversation-handoff'

export * from './commands'
export * from './handoff'
export * from './handoff-authority'
export * from './handoff-observation'
export * from './transcript'
export * from './types'
export * from './history'
export * from './follow-ups'
export * from './steer'
export * from './steer-latency'
export * from './checkpoint-restore'
export * from './attachments'
export type { TerminalHandoff } from './conversation-handoff'
export type { AgentChoices, AgentHarnessChoice } from './agent-switch'

const lifecycleByEvent: Readonly<Record<string, ChatConversationStatus>> = {
  'session.starting': 'preparing',
  'session.ready': 'ready',
  'session.resumed': 'active',
  'session.disconnected': 'disconnected',
  'session.completed': 'completed',
  'session.failed': 'failed',
  'session.cancelled': 'cancelled',
}

/** Matches the host's durable session-create result replay window. */
export const CHAT_CREATE_REPLAY_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000

/** Conversations no longer on screen whose events stay in memory, so going back to one is instant. */
export const CHAT_CLOSED_TRANSCRIPTS_KEPT = 8

// Parsed once per event: every projection compares each retained event a few
// times, and parsing the decimal string was most of a draft keystroke's cost.
const parsedSequences = new WeakMap<RuntimeEvent, bigint>()

function eventSequence(event: RuntimeEvent): bigint {
  let parsed = parsedSequences.get(event)
  if (parsed === undefined) {
    try {
      parsed = BigInt(event.seq)
    } catch {
      parsed = -1n
    }
    parsedSequences.set(event, parsed)
  }
  return parsed
}

function compareEvents(left: RuntimeEvent, right: RuntimeEvent): number {
  if (left.generation !== right.generation) return left.generation < right.generation ? -1 : 1
  const leftSequence = eventSequence(left)
  const rightSequence = eventSequence(right)
  return leftSequence === rightSequence ? 0 : leftSequence < rightSequence ? -1 : 1
}

function mergeSessionEvents(
  runtimeSessionId: string,
  existing: readonly RuntimeEvent[],
  incoming: readonly RuntimeEvent[]
): RuntimeEvent[] {
  const merged = [...existing]
  for (const event of incoming) {
    if (event.runtimeSessionId !== runtimeSessionId) continue
    // The incoming identity is invariant across the scan; the previous
    // predicate rebuilt it for every retained event on every frame.
    const id = eventIdentity(event)
    let alreadyPresent = false
    for (const entry of merged)
      if (eventIdentity(entry) === id) {
        alreadyPresent = true
        break
      }
    if (alreadyPresent) continue
    merged.push(event)
  }
  // Streamed events arrive in ascending sequence, so the common case is already
  // ordered and within the retention window: skip the sort entirely. A Set of
  // identities was tried here for batch appends and measured WORSE in the
  // dominant single-append-per-frame shape (0.237ms vs 0.160ms at 1000 events),
  // because rebuilding the Set costs more than the one scan it replaces.
  if (merged.length <= CHAT_EVENT_RETENTION_LIMIT && isOrdered(compareEvents, merged)) return merged
  return merged.toSorted(compareEvents).slice(-CHAT_EVENT_RETENTION_LIMIT)
}

/** True when `values` is already in ascending order under `compare`. */
function isOrdered(compare: (a: RuntimeEvent, b: RuntimeEvent) => number, values: RuntimeEvent[]) {
  for (let index = 1; index < values.length; index += 1)
    if (compare(values[index - 1]!, values[index]!) > 0) return false
  return true
}

function payloadText(event: RuntimeEvent): string | undefined {
  if (
    event.kind !== 'turn.user_input' ||
    event.payload === null ||
    typeof event.payload !== 'object'
  )
    return undefined
  const payload = event.payload as Record<string, unknown>
  for (const key of ['text', 'content', 'message']) {
    const value = payload[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
  }
  return undefined
}

/** Derive a title from canonical user-turn events; never from terminal bytes. */
export function deriveConversationTitle(
  session: RuntimeSession,
  events: readonly RuntimeEvent[]
): string {
  // Linear minimum rather than a full sort: the answer is the FIRST prompt in
  // sequence order, so sorting the whole window to read element zero was
  // O(n log n) for an O(n) question. The minimum is taken over events that
  // actually carry prompt text, matching the original `map(payloadText).find()`
  // — taking the minimum over all events would drop an earlier non-prompt
  // event's contribution to the search.
  let firstText: string | undefined
  let first: RuntimeEvent | undefined
  for (const event of events) {
    if (event.runtimeSessionId !== session.id || event.generation > session.generation) continue
    const text = payloadText(event)
    if (text === undefined) continue
    if (first === undefined || compareEvents(event, first) < 0) {
      first = event
      firstText = text
    }
  }
  return conversationTitle(firstText, session.displayName?.trim() || 'New conversation')
}

/** Lifecycle status comes from canonical session state/events only. */
export function deriveConversationStatus(
  session: RuntimeSession,
  events: readonly RuntimeEvent[]
): ChatConversationStatus {
  // Same shape: a linear maximum instead of sorting the window to read the
  // last element.
  let latest: RuntimeEvent | undefined
  for (const event of events) {
    if (event.runtimeSessionId !== session.id || event.generation !== session.generation) continue
    if (latest === undefined || compareEvents(event, latest) > 0) latest = event
  }
  return (latest ? lifecycleByEvent[latest.kind] : undefined) ?? session.lifecycle
}

export function projectChatConversations(
  input: ConversationRegistryInput
): ChatConversationProjection {
  const projectsById = new Map(
    input.projects
      .filter((project) => sameScope(project.scope, input.scope))
      .map((project) => [project.id, project])
  )
  const conversations: ChatConversation[] = []
  for (const session of input.sessions) {
    if (!sameScope(session.scope, input.scope)) continue
    const project = projectsById.get(session.projectId)
    if (!project) continue
    const events = [...(input.events?.get(session.id) ?? [])]
    // The window's ends by a linear scan; sorting a copy to read two elements
    // cost a BigInt parse per comparison on every projection.
    let oldest: RuntimeEvent | undefined
    let newest: RuntimeEvent | undefined
    for (const event of events) {
      if (oldest === undefined || compareEvents(event, oldest) < 0) oldest = event
      if (newest === undefined || compareEvents(event, newest) > 0) newest = event
    }
    const draft = normalizeChatDraft(input.drafts?.get(session.id) ?? '')
    conversations.push({
      runtimeSessionId: session.id,
      scope: input.scope,
      projectId: session.projectId,
      repoId: session.repoId,
      worktreeId: session.worktreeId,
      title: deriveConversationTitle(session, events),
      status: deriveConversationStatus(session, events),
      archived: session.archived,
      projection: session.projection,
      generation: session.generation,
      version: session.version,
      ...(session.activeHarnessRunId !== undefined
        ? { activeHarnessRunId: session.activeHarnessRunId }
        : {}),
      ...(session.taskId !== undefined ? { taskId: session.taskId } : {}),
      ...(session.executionMode !== undefined ? { executionMode: session.executionMode } : {}),
      draft: draft.text,
      draftBlocks: draft.blocks,
      events,
      retention: {
        maxEvents: 1_000,
        ...(oldest ? { oldestSequence: oldest.seq } : {}),
        ...(newest ? { newestSequence: newest.seq } : {}),
        // A projected event array has no proof that earlier retained windows
        // were loaded. Only the runtime-events-v1 stream can supply that fact.
        complete: false,
      },
    })
  }
  // One pass to bucket conversations by project, instead of re-filtering the
  // whole conversation list inside the project map (O(projects x conversations)).
  const conversationIdsByProject = new Map<string, string[]>()
  for (const conversation of conversations) {
    const bucket = conversationIdsByProject.get(conversation.projectId)
    if (bucket) bucket.push(conversation.runtimeSessionId)
    else conversationIdsByProject.set(conversation.projectId, [conversation.runtimeSessionId])
  }
  const projects = input.projects
    .filter((project) => sameScope(project.scope, input.scope))
    .map<ChatProjectProjection>((project) => ({
      id: project.id,
      name: devProjectDisplayName(project.id, input.projectNames),
      conversationIds: conversationIdsByProject.get(project.id) ?? [],
    }))
  return { scope: input.scope, projects, conversations }
}

export type ChatConversationModel = Readonly<{
  create(input: ConversationCreateInput): Promise<ChatConversation>
  /**
   * Starts an agent in a session that exists but runs none yet, such as one opened from the
   * sidebar (`dev.session.launchHarness` with an installation, else `dev.session.launchDefault`).
   * The same model rule as `create` applies: no `modelId` consults `initialModel`, and a blocked
   * default launches nothing.
   */
  launch(runtimeSessionId: string, input: ConversationLaunchInput): Promise<ChatConversation>
  /**
   * `launch`, reopening the conversation `fromHarnessRunId` (an ended run of this session) held.
   * When the host cannot reopen it (`capability_unavailable`, `not_found`), launches once more
   * without it: a fresh conversation. Any other refusal stands.
   */
  relaunch(
    runtimeSessionId: string,
    input: ConversationLaunchInput,
    fromHarnessRunId: string
  ): Promise<ChatConversation>
  /**
   * Moves the session's agent from chat into its CLI: stops the structured run (the active one, or
   * `harnessRunId`, which may have ended), closes a structured connection still open, waits a
   * bounded time for the host to see both gone, and starts the same harness in a new terminal
   * reopening its conversation, as `relaunch`. Resolves with that terminal, when the host names it.
   */
  handoffToTerminal(runtimeSessionId: string, harnessRunId?: string): Promise<TerminalHandoff>
  attach(runtimeSessionId: string): Promise<ChatConversation>
  list(options?: {
    projectId?: string
    worktreeId?: string
    archived?: boolean
    cursor?: string
    limit?: number
  }): Promise<readonly ChatConversation[]>
  remember(session: RuntimeSession, events?: readonly RuntimeEvent[]): ChatConversation
  project(): ChatConversationProjection
  setDraft(runtimeSessionId: string, draft: string | ChatDraftValue): ChatConversation
  draftRevision(runtimeSessionId: string): number
  setDraftIfCurrent(
    runtimeSessionId: string,
    generation: number,
    draft: string | ChatDraftValue,
    expectedRevision?: number
  ): ChatConversation | undefined
  createPasteBlockId(runtimeSessionId: string, generation: number): string
  switchTo(runtimeSessionId: string): ChatConversation
  resume(runtimeSessionId: string, harnessRunId?: string): Promise<ChatConversation>
  cancel(runtimeSessionId: string, harnessRunId?: string): Promise<ChatConversation>
  /**
   * Answers a local harness's permission request that its host marked answerable here
   * (`dev.harness.approval-answer`). The request's own session, generation, run, id and digest go
   * back unchanged for the host to check against what it holds; the host, not this surface, picks
   * the harness's option. Rejects when the event is not such a request.
   */
  answerApproval(event: RuntimeEvent, decision: 'approved' | 'denied'): Promise<void>
  /**
   * Answers a question a local harness asked and its host marked answerable here
   * (`dev.harness.question-answer`); the host checks the answers against the questions it recorded.
   */
  answerQuestion(event: RuntimeEvent, answers: readonly RuntimeQuestionAnswer[]): Promise<void>
  archive(runtimeSessionId: string, reason?: string): Promise<ChatConversation>
  unarchive(runtimeSessionId: string): Promise<ChatConversation>
  /**
   * Sends a message. `attachmentIds` names files already stored for this session generation; the
   * host opens them when it hands the message over and sends their text with it (#1392).
   */
  send(
    runtimeSessionId: string,
    text: string,
    options?: Readonly<{ attachmentIds?: readonly string[] }>
  ): Promise<void>
  /**
   * The state the host holds for the session's active harness run, or undefined when it has none.
   * The session's lifecycle stays `active` while a run waits for the next message; this says which.
   */
  runState(runtimeSessionId: string): Promise<HarnessRunState | undefined>
  /**
   * The host's records of the session's newest runs (`dev.harness.runs`): which terminal each runs
   * in, what it was launched with, and its state, for a chat whose event window no longer holds the
   * run's own facts (a long conversation opened again after an app restart).
   */
  runs(runtimeSessionId: string): Promise<readonly HarnessRun[]>
  /** The authorized host follow-up queue (#1393). Reads and changes only what the host answers. */
  followUps: FollowUpQueuePort
  /** The authorized host steer for a running turn (`dev.session.steer`, adea#451). */
  steer: SteerPort
  /** The host's checkpoint restore (`dev.session.restoreCheckpoint`); the host decides and answers. */
  checkpointRestore: CheckpointRestorePort
  /** The host's local attachment store (`dev.session.attachmentUpload` / `attachmentRemove`). */
  attachments: AttachmentPort
  openTranscript(
    runtimeSessionId: string,
    options?: { fromSequence?: string; source?: RuntimeEvent['source'] }
  ): Promise<
    Pick<RuntimeEventStream, 'state' | 'subscribe' | 'close'> &
      Partial<Pick<RuntimeEventStream, 'deliveredThrough' | 'loadOlder' | 'hasOlder'>>
  >
}>

export function createChatConversationModel(
  service: DevRuntimeService,
  scope: Scope,
  options: ConversationModelOptions = {}
): ChatConversationModel {
  const sessions = new Map<string, RuntimeSession>()
  const events = new Map<string, RuntimeEvent[]>()
  // How many open transcripts read each session, least recently used first. An older closed
  // session's events are dropped: opening it again replays them from the host's log.
  const transcripts = new Map<string, number>()
  const touchTranscript = (runtimeSessionId: string, change = 0) => {
    const open = (transcripts.get(runtimeSessionId) ?? 0) + change
    transcripts.delete(runtimeSessionId)
    transcripts.set(runtimeSessionId, open)
  }
  const dropClosedEvents = () => {
    let kept = 0
    for (const [id, open] of [...transcripts].toReversed()) {
      if (open > 0 || ++kept <= CHAT_CLOSED_TRANSCRIPTS_KEPT) continue
      transcripts.delete(id)
      events.delete(id)
    }
  }
  const drafts = new Map<string, ChatDraftValue>()
  const draftRevisions = new Map<string, number>()
  const projects: Project[] = []
  type CreateRequest = {
    fingerprint: string
    promise?: Promise<ChatConversation>
    result?: ChatConversation
    /**
     * The initial-model choice made before the host create was dispatched, including "no model".
     * A retry under the same idempotency key replays it instead of deciding again, so the host
     * never sees two different launch bodies for one key.
     */
    initial?: Readonly<{ modelId?: string }>
    createdAt: number
    expirationTimer?: ReturnType<typeof setTimeout>
  }
  const createRequests = new Map<string, CreateRequest>()
  const now = options.now ?? (() => new Date())
  const randomId = options.randomId ?? (() => crypto.randomUUID())
  let pasteBlockSequence = 0

  const projectSessions = (only: readonly RuntimeSession[]): ChatConversationProjection => {
    const projectNames = options.projectNames?.()
    return projectChatConversations({
      scope,
      projects,
      ...(projectNames ? { projectNames } : {}),
      sessions: only,
      events,
      drafts,
    })
  }
  const registry = (): ChatConversationProjection => projectSessions([...sessions.values()])
  /**
   * One session's conversation. Projecting every session to read one made a
   * draft keystroke and each `remember` cost the whole registry (a session
   * list remembered N sessions in O(N^2)).
   */
  const conversationOf = (runtimeSessionId: string): ChatConversation | undefined => {
    const session = sessions.get(runtimeSessionId)
    return session ? projectSessions([session]).conversations[0] : undefined
  }
  const loadHierarchy = async (): Promise<void> => {
    const projectPage = await executeChatCommand<DevRuntimePage<Project>>(
      service,
      buildDevCommand({ operation: 'dev.project.list', scope, body: {} })
    )
    if (projectPage.nextCursor !== undefined)
      throw new ChatRuntimeError({
        code: 'invalid_state',
        retryable: true,
        message: 'The project registry page must be complete before projection.',
      })
    projects.splice(0, projects.length, ...projectPage.items)
  }
  const requireConversation = (runtimeSessionId: string): ChatConversation => {
    const conversation = conversationOf(runtimeSessionId)
    if (!conversation)
      throw new ChatRuntimeError({
        code: 'not_found',
        retryable: false,
        message: `Runtime session ${runtimeSessionId} was not found.`,
      })
    return conversation
  }
  const remember = (
    session: RuntimeSession,
    newEvents: readonly RuntimeEvent[] = []
  ): ChatConversation => {
    if (!sameScope(session.scope, scope))
      throw new ChatRuntimeError({
        code: 'identity_mismatch',
        retryable: false,
        message: 'Runtime session belongs to another scope.',
      })
    if (!projects.some((project) => project.id === session.projectId))
      throw new ChatRuntimeError({
        code: 'not_found',
        retryable: true,
        message: 'The canonical project registry has not resolved this session.',
      })
    sessions.set(session.id, session)
    events.set(session.id, mergeSessionEvents(session.id, events.get(session.id) ?? [], newEvents))
    return requireConversation(session.id)
  }
  const refresh = async (runtimeSessionId: string): Promise<ChatConversation> => {
    const command = buildDevCommand({
      operation: 'dev.session.get',
      scope,
      body: { runtimeSessionId },
      resource: sessions.has(runtimeSessionId)
        ? sessionResource(sessions.get(runtimeSessionId)!)
        : undefined,
    })
    return remember(
      await executeChatCommand<RuntimeSession>(service, command),
      events.get(runtimeSessionId)
    )
  }
  const create = async (input: ConversationCreateInput): Promise<ChatConversation> => {
    const hasAgentProfileId = input.agentProfileId !== undefined
    const hasAgentProfileVersion = input.agentProfileVersion !== undefined
    if (
      hasAgentProfileId !== hasAgentProfileVersion ||
      (input.initialPrompt !== undefined && (!hasAgentProfileId || !hasAgentProfileVersion))
    )
      throw new ChatRuntimeError({
        code: 'invalid_state',
        retryable: false,
        message: 'An agent profile is required when creating a prompted conversation.',
      })
    const idempotencyKey = input.idempotencyKey ?? randomId()
    const cutoff = now().getTime() - CHAT_CREATE_REPLAY_RETENTION_MS
    for (const [key, request] of createRequests) {
      if (request.createdAt <= cutoff) {
        if (request.expirationTimer !== undefined) clearTimeout(request.expirationTimer)
        createRequests.delete(key)
      }
    }
    const fingerprint = JSON.stringify({ ...input, idempotencyKey: undefined })
    const existing = createRequests.get(idempotencyKey)
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        throw new ChatRuntimeError({
          code: 'idempotency_conflict',
          retryable: false,
          message: 'The idempotency key was reused for another conversation.',
        })
      if (existing.result) return existing.result
      if (existing.promise) return existing.promise
    }
    const prompted = input.initialPrompt !== undefined && input.initialPrompt.trim().length > 0
    if (prompted && !existing) beginInitialReply(scope, idempotencyKey)
    const request: CreateRequest = {
      fingerprint,
      createdAt: now().getTime(),
      // A retry after transport loss builds a fresh request but keeps the original choice.
      ...(existing?.initial ? { initial: existing.initial } : {}),
    }
    const promise = (async () => {
      await loadHierarchy()
      if (!projects.some((project) => project.id === input.projectId))
        throw new ChatRuntimeError({
          code: 'not_found',
          retryable: true,
          message: 'The canonical project registry has not resolved this conversation project.',
        })
      // Resolved before the session exists: a blocked default must not leave an unlaunched session.
      // Only a choice made before the host create is dispatched is kept, so a refused or
      // unreadable default can still be retried after its recovery path.
      if (request.initial === undefined) {
        const launches = input.agentProfileId !== undefined || input.initialPrompt !== undefined
        let modelId: string | undefined
        if (
          launches &&
          input.modelId === undefined &&
          input.harnessDefaultModel !== true &&
          options.initialModel
        ) {
          const decision = await options.initialModel()
          if (decision.kind === 'blocked')
            throw new ChatRuntimeError({
              code: 'capability_unavailable',
              retryable: true,
              message: decision.message,
            })
          if (decision.kind === 'model') modelId = decision.modelId
        }
        request.initial = modelId === undefined ? {} : { modelId }
      }
      const launchInput =
        request.initial.modelId === undefined
          ? input
          : { ...input, modelId: request.initial.modelId }
      const createCommand = buildDevCommand({
        operation: 'dev.session.create',
        scope,
        body: createBody(input),
        idempotencyKey,
      })
      const created = await executeChatCommand<RuntimeSession>(service, createCommand)
      const currentRequest = createRequests.get(idempotencyKey)
      if (currentRequest !== request) {
        // A newer request owns this key after the replay window elapsed. Do
        // not admit the late response into the projection; let the caller
        // observe the replacement result when it is available.
        if (currentRequest?.result) return currentRequest.result
        if (currentRequest?.promise) return currentRequest.promise
        return requireConversation(created.id)
      }
      let canonical = remember(created)
      if (input.agentProfileId !== undefined || input.initialPrompt !== undefined) {
        // An expired pending request may finish after a newer retry has
        // replayed the same host idempotency key. Only the current request
        // may orchestrate the launch, so a late transport response cannot
        // duplicate the side effect.
        if (createRequests.get(idempotencyKey) !== request) return canonical
        const launchOperation = input.harnessInstallationId
          ? 'dev.session.launchHarness'
          : 'dev.session.launchDefault'
        const launchCommand = buildDevCommand({
          operation: launchOperation,
          scope,
          body: launchBody(created, launchInput),
          resource: sessionResource(created),
          idempotencyKey,
        })
        await executeChatCommand(service, launchCommand)
        canonical = await refresh(created.id)
      }
      return canonical
    })()
    request.promise = promise as Promise<ChatConversation>
    createRequests.set(idempotencyKey, request)
    const expirationTimer = setTimeout(() => {
      if (createRequests.get(idempotencyKey) === request) createRequests.delete(idempotencyKey)
    }, CHAT_CREATE_REPLAY_RETENTION_MS)
    request.expirationTimer = expirationTimer
    if (typeof expirationTimer === 'object' && expirationTimer !== null)
      (expirationTimer as { unref?: () => void }).unref?.()
    try {
      const result = await promise
      if (createRequests.get(idempotencyKey) === request) {
        request.result = result
        if (prompted)
          bindInitialReply(scope, idempotencyKey, result.runtimeSessionId, result.generation)
      }
      return result
    } catch (error) {
      if (prompted && createRequests.get(idempotencyKey) === request)
        refuseInitialReply(scope, idempotencyKey)
      // A transport loss may follow a committed host create. Keep the body's
      // fingerprint, but retry the same key through the durable host replay.
      if (createRequests.get(idempotencyKey) === request) request.promise = undefined
      throw error
    } finally {
      if (createRequests.get(idempotencyKey) === request) request.promise = undefined
    }
  }
  const launch = async (
    runtimeSessionId: string,
    input: ConversationLaunchInput
  ): Promise<ChatConversation> => {
    if (!sessions.has(runtimeSessionId)) await attach(runtimeSessionId)
    const current = sessions.get(runtimeSessionId)
    if (!current)
      throw new ChatRuntimeError({
        code: 'not_found',
        retryable: false,
        message: `Runtime session ${runtimeSessionId} was not found.`,
      })
    // Only `dev.session.launchHarness` reopens a conversation; it reopens in the same harness.
    if (input.resumeFromHarnessRunId !== undefined && input.harnessInstallationId === undefined)
      throw new ChatRuntimeError({
        code: 'invalid_state',
        retryable: false,
        message: 'Reopening a conversation needs the harness that held it.',
      })
    let modelId = input.modelId
    if (modelId === undefined && input.harnessDefaultModel !== true && options.initialModel) {
      const decision = await options.initialModel()
      if (decision.kind === 'blocked')
        throw new ChatRuntimeError({
          code: 'capability_unavailable',
          retryable: true,
          message: decision.message,
        })
      if (decision.kind === 'model') modelId = decision.modelId
    }
    const launchInput = {
      ...input,
      projectId: current.projectId,
      repoId: current.repoId,
      worktreeId: current.worktreeId,
      ...(modelId !== undefined ? { modelId } : {}),
    }
    await executeChatCommand(
      service,
      buildDevCommand({
        operation: input.harnessInstallationId
          ? 'dev.session.launchHarness'
          : 'dev.session.launchDefault',
        scope,
        body: launchBody(current, launchInput),
        resource: sessionResource(current),
        idempotencyKey: input.idempotencyKey ?? randomId(),
      })
    )
    return refresh(runtimeSessionId)
  }
  const attach = async (runtimeSessionId: string): Promise<ChatConversation> => {
    await loadHierarchy()
    let cursor: string | undefined
    const seenCursors = new Set<string>()
    let session: RuntimeSession | undefined
    do {
      const body = cursor === undefined ? { limit: 500 } : { cursor, limit: 500 }
      const page = await executeChatCommand<DevRuntimePage<RuntimeSession>>(
        service,
        buildDevCommand({ operation: 'dev.session.list', scope, body })
      )
      session = page.items.find((item) => item.id === runtimeSessionId)
      if (session) break
      if (page.nextCursor !== undefined) {
        if (seenCursors.has(page.nextCursor))
          throw new ChatRuntimeError({
            code: 'invalid_state',
            retryable: true,
            message: 'The runtime session list returned a repeated cursor.',
          })
        seenCursors.add(page.nextCursor)
      }
      cursor = page.nextCursor
    } while (cursor !== undefined)
    if (!session)
      throw new ChatRuntimeError({
        code: 'not_found',
        retryable: false,
        message: `Runtime session ${runtimeSessionId} was not found.`,
      })
    // The view that asked reads this window next, just after it closes the one it shows.
    touchTranscript(runtimeSessionId)
    return remember(session)
  }
  const mutateSession = async (
    runtimeSessionId: string,
    operation: 'dev.session.resumeHarness' | 'dev.session.cancelHarness',
    harnessRunId?: string
  ): Promise<ChatConversation> => {
    const current = sessions.get(runtimeSessionId)
      ? requireConversation(runtimeSessionId)
      : await attach(runtimeSessionId)
    const runId = harnessRunId ?? current.activeHarnessRunId
    if (!runId)
      throw new ChatRuntimeError({
        code: 'invalid_state',
        retryable: false,
        message: 'No harness run is bound to this session.',
      })
    const command = buildDevCommand({
      operation,
      scope,
      body: { runtimeSessionId, expectedGeneration: current.generation, harnessRunId: runId },
      resource: sessionResource(sessions.get(runtimeSessionId)!),
    })
    await executeChatCommand(service, command)
    return refresh(runtimeSessionId)
  }
  const answerApproval = async (
    event: RuntimeEvent,
    decision: 'approved' | 'denied'
  ): Promise<void> => {
    const payload =
      event.kind === 'approval.requested'
        ? decodeRuntimeInteractionPayload(event.kind, event.payload)
        : undefined
    const answerable =
      payload !== undefined &&
      'eligibility' in payload &&
      payload.eligibility.eligible &&
      payload.eligibility.command === HARNESS_APPROVAL_ANSWER_COMMAND &&
      'effectDigest' in payload &&
      payload.effectDigest !== undefined &&
      event.harnessRunId !== undefined
    if (!answerable)
      throw new ChatRuntimeError({
        code: 'capability_unavailable',
        retryable: false,
        message: 'This approval cannot be answered here.',
      })
    const runtimeSessionId = event.runtimeSessionId
    const current = sessions.get(runtimeSessionId)
      ? requireConversation(runtimeSessionId)
      : await attach(runtimeSessionId)
    if (current.generation !== event.generation)
      throw new ChatRuntimeError({
        code: 'stale_generation',
        retryable: false,
        message: 'The session moved on since this approval was asked.',
      })
    await executeChatCommand(
      service,
      buildDevCommand({
        operation: 'dev.session.answerHarnessApproval',
        scope,
        body: {
          runtimeSessionId,
          expectedGeneration: event.generation,
          harnessRunId: event.harnessRunId,
          approvalRequestId: payload.requestId,
          effectDigest: payload.effectDigest,
          decision,
        },
        resource: sessionResource(sessions.get(runtimeSessionId)!),
      })
    )
  }
  const answerQuestion = async (
    event: RuntimeEvent,
    answers: readonly RuntimeQuestionAnswer[]
  ): Promise<void> => {
    const payload =
      event.kind === 'question.requested'
        ? decodeRuntimeInteractionPayload(event.kind, event.payload)
        : undefined
    if (
      !payload ||
      !('eligibility' in payload) ||
      !payload.eligibility.eligible ||
      payload.eligibility.command !== HARNESS_QUESTION_ANSWER_COMMAND ||
      event.harnessRunId === undefined
    )
      throw new ChatRuntimeError({
        code: 'capability_unavailable',
        retryable: false,
        message: 'This question cannot be answered here.',
      })
    const { runtimeSessionId } = event
    const current = sessions.get(runtimeSessionId)
      ? requireConversation(runtimeSessionId)
      : await attach(runtimeSessionId)
    if (current.generation !== event.generation)
      throw new ChatRuntimeError({
        code: 'stale_generation',
        retryable: false,
        message: 'The session moved on since this question was asked.',
      })
    await executeChatCommand(
      service,
      buildDevCommand({
        operation: 'dev.session.answerHarnessQuestion',
        scope,
        body: {
          runtimeSessionId,
          expectedGeneration: event.generation,
          harnessRunId: event.harnessRunId,
          questionRequestId: payload.requestId,
          answers,
        },
        resource: sessionResource(sessions.get(runtimeSessionId)!),
      })
    )
  }
  const archive = async (runtimeSessionId: string, reason?: string): Promise<ChatConversation> => {
    const current = sessions.get(runtimeSessionId)
      ? requireConversation(runtimeSessionId)
      : await attach(runtimeSessionId)
    const command = buildDevCommand({
      operation: 'dev.session.archive',
      scope,
      body: {
        runtimeSessionId,
        expectedGeneration: current.generation,
        ...(reason !== undefined ? { reason } : {}),
      },
      resource: sessionResource(sessions.get(runtimeSessionId)!),
    })
    await executeChatCommand(service, command)
    return refresh(runtimeSessionId)
  }
  const unarchive = async (runtimeSessionId: string): Promise<ChatConversation> => {
    const current = sessions.get(runtimeSessionId)
      ? requireConversation(runtimeSessionId)
      : await attach(runtimeSessionId)
    const command = buildDevCommand({
      operation: 'dev.session.unarchive',
      scope,
      body: { runtimeSessionId, expectedGeneration: current.generation },
      resource: sessionResource(sessions.get(runtimeSessionId)!),
    })
    await executeChatCommand(service, command)
    return refresh(runtimeSessionId)
  }
  const followUps = createFollowUpQueuePort(service, scope, { now, randomId })
  const steer = createSteerPort(service, scope, { now, randomId })
  /**
   * A message whose send has not finished, by session. The person sends it again when the answer
   * is lost or the hand-over fails; the same key, id and version then make the host answer for
   * the message it already holds instead of queueing it a second time.
   */
  const unfinishedSends = new Map<
    string,
    Readonly<{ fingerprint: string; key: string; messageId: string; version: number }>
  >()
  const enqueueOnce = async (
    identity: FollowUpIdentity,
    text: string,
    attachmentIds: readonly string[]
  ): Promise<FollowUpQueueSnapshot> => {
    const session = identity.runtimeSessionId
    const fingerprint = JSON.stringify([identity.generation, text, attachmentIds])
    const enqueue = async (attempt: { key: string; messageId: string; version: number }) => {
      try {
        return await followUps.enqueue(identity, {
          expectedVersion: attempt.version,
          messageId: attempt.messageId,
          text,
          idempotencyKey: attempt.key,
          ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
        })
      } catch (error) {
        if (definitelyRefused(error)) unfinishedSends.delete(session)
        throw error
      }
    }
    const unfinished = unfinishedSends.get(session)
    if (unfinished?.fingerprint === fingerprint) {
      const held = await enqueue(unfinished).catch((error: unknown) => {
        // The host looks for the key before the version: a stale repeat never landed.
        if (error instanceof ChatRuntimeError && error.code === 'stale_version') return undefined
        throw error
      })
      if (
        held?.items.some((item) => item.id === unfinished.messageId) ||
        held?.lastDelivery?.messageId === unfinished.messageId
      )
        return held!
      // Never landed, or taken out of the queue since: this is a new message.
    }
    const queued = await followUps.read(identity)
    const attempt = {
      fingerprint,
      key: `send-${randomId()}`.replace(/[^\x21-\x7e]/g, '-').slice(0, 128),
      messageId: `msg-${randomId()}`.replace(/[^\x21-\x7e]/g, '-').slice(0, 128),
      version: queued.version,
    }
    unfinishedSends.set(session, attempt)
    return enqueue(attempt)
  }
  const send = async (
    runtimeSessionId: string,
    text: string,
    sendOptions: Readonly<{ attachmentIds?: readonly string[] }> = {}
  ): Promise<void> => {
    const attachmentIds = sendOptions.attachmentIds ?? []
    const conversation = requireConversation(runtimeSessionId)
    if (conversation.archived || !['active', 'ready'].includes(conversation.status))
      throw new ChatRuntimeError({
        code: 'invalid_state',
        retryable: false,
        message: 'Chat input is unavailable for this session state.',
      })
    const input = makeChatUserInput({
      runtimeSessionId,
      generation: conversation.generation,
      text,
      now,
    })
    if (options.sendInput) {
      // The dedicated input transport carries text only; never drop files silently.
      if (attachmentIds.length > 0)
        throw new ChatRuntimeError({
          code: 'capability_unavailable',
          retryable: false,
          message: 'This session cannot send attachments with a message.',
        })
      await options.sendInput(input)
      return
    }
    // No dedicated input transport: a message joins the session's follow-up queue and is handed
    // over as soon as the harness is waiting for it; while it is busy the message stays queued.
    const identity = { runtimeSessionId, generation: conversation.generation }
    const enqueued = await enqueueOnce(identity, input.text, attachmentIds)
    // A repeated send whose message was handed over already leaves nothing to deliver.
    const messageId = unfinishedSends.get(runtimeSessionId)?.messageId
    if (enqueued.delivery === 'ready' && enqueued.items.some((item) => item.id === messageId))
      await followUps.deliver(identity, { expectedVersion: enqueued.version })
    unfinishedSends.delete(runtimeSessionId)
  }
  const openTranscript = async (
    runtimeSessionId: string,
    streamOptions: { fromSequence?: string; source?: RuntimeEvent['source'] } = {}
  ) => {
    const current = sessions.get(runtimeSessionId)
      ? requireConversation(runtimeSessionId)
      : await attach(runtimeSessionId)
    const stream = await openRuntimeEventStream({
      service,
      scope,
      runtimeSessionId,
      resource: sessionResource(sessions.get(runtimeSessionId)!),
      generation: current.generation,
      ...(streamOptions.fromSequence !== undefined
        ? { fromSequence: streamOptions.fromSequence }
        : {}),
      ...(streamOptions.source !== undefined ? { source: streamOptions.source } : {}),
      onAccepted: (event) =>
        events.set(
          runtimeSessionId,
          mergeSessionEvents(runtimeSessionId, events.get(runtimeSessionId) ?? [], [event])
        ),
      onHistoryAccepted: (historyEvents) => {
        if (sessions.get(runtimeSessionId)?.generation !== current.generation) return
        events.set(
          runtimeSessionId,
          mergeSessionEvents(runtimeSessionId, events.get(runtimeSessionId) ?? [], historyEvents)
        )
      },
    })
    touchTranscript(runtimeSessionId, 1)
    let closed = false
    return {
      ...stream,
      close: () => {
        stream.close()
        if (closed) return
        closed = true
        touchTranscript(runtimeSessionId, -1)
        dropClosedEvents()
      },
    }
  }

  const setDraft = (runtimeSessionId: string, draft: string | ChatDraftValue): ChatConversation => {
    requireConversation(runtimeSessionId)
    drafts.set(runtimeSessionId, normalizeChatDraft(draft))
    draftRevisions.set(runtimeSessionId, (draftRevisions.get(runtimeSessionId) ?? 0) + 1)
    return requireConversation(runtimeSessionId)
  }
  const draftRevision = (runtimeSessionId: string): number =>
    draftRevisions.get(runtimeSessionId) ?? 0
  const setDraftIfCurrent = (
    runtimeSessionId: string,
    generation: number,
    draft: string | ChatDraftValue,
    expectedRevision?: number
  ): ChatConversation | undefined => {
    const current = conversationOf(runtimeSessionId)
    if (current?.generation !== generation) return undefined
    const revision = draftRevision(runtimeSessionId)
    if (expectedRevision !== undefined && expectedRevision !== revision) return undefined
    return setDraft(runtimeSessionId, draft)
  }

  const createPasteBlockId = (runtimeSessionId: string, generation: number): string => {
    const current = requireConversation(runtimeSessionId)
    if (current.generation !== generation)
      throw new ChatRuntimeError({
        code: 'invalid_state',
        retryable: false,
        message: 'Paste block identity does not belong to the current session generation.',
      })
    if (pasteBlockSequence >= Number.MAX_SAFE_INTEGER)
      throw new ChatRuntimeError({
        code: 'invalid_state',
        retryable: false,
        message: 'Paste block identity space is exhausted.',
      })
    // The count starts again after a restart and in every window, while a kept draft brings its own
    // blocks. Two blocks with one id would both be sent as their labels, not as their text.
    const taken = new Set(current.draftBlocks.map((block) => block.id))
    let id: string
    do {
      pasteBlockSequence += 1
      id = `paste-${pasteBlockSequence.toString(36)}`
    } while (taken.has(id))
    return id
  }

  const runState = async (runtimeSessionId: string): Promise<HarnessRunState | undefined> => {
    const active = sessions.get(runtimeSessionId)?.activeHarnessRunId
    if (!active) return undefined
    const page = await executeChatCommand<{ items: readonly HarnessRun[] }>(
      service,
      buildDevCommand({
        operation: 'dev.harness.runs',
        scope,
        body: { runtimeSessionId, limit: 20 },
      })
    )
    return page.items.find((run) => run.id === active)?.state
  }

  const runs = async (runtimeSessionId: string): Promise<readonly HarnessRun[]> => {
    const page = await executeChatCommand<{ items: readonly HarnessRun[] }>(
      service,
      buildDevCommand({
        operation: 'dev.harness.runs',
        scope,
        body: { runtimeSessionId, limit: 20 },
      })
    )
    return page.items.filter((run) => run.runtimeSessionId === runtimeSessionId)
  }

  const relaunch = (
    runtimeSessionId: string,
    input: ConversationLaunchInput,
    fromHarnessRunId: string
  ) => launchContinuing(launch, runtimeSessionId, input, fromHarnessRunId)
  const handoffDeps = {
    service,
    scope,
    conversation: async (id: string) =>
      sessions.has(id) ? requireConversation(id) : await attach(id),
    cancel: (id: string, runId: string) => mutateSession(id, 'dev.session.cancelHarness', runId),
    refresh,
    launch,
    ...(options.handoffWait ? { wait: options.handoffWait } : {}),
  }
  const handoffToTerminal = (runtimeSessionId: string, harnessRunId?: string) =>
    handoffStructuredRunToTerminal(handoffDeps, runtimeSessionId, harnessRunId)

  return {
    create,
    launch,
    relaunch,
    handoffToTerminal,
    attach,
    runState,
    runs,
    async list(listOptions = {}) {
      const sessionPage = await executeChatCommand<DevRuntimePage<RuntimeSession>>(
        service,
        buildDevCommand({ operation: 'dev.session.list', scope, body: listOptions })
      )
      await loadHierarchy()
      for (const item of sessionPage.items) remember(item)
      if (
        sessionPage.nextCursor === undefined &&
        listOptions.projectId === undefined &&
        listOptions.worktreeId === undefined &&
        listOptions.archived === undefined &&
        listOptions.cursor === undefined &&
        listOptions.limit === undefined
      ) {
        const currentIds = new Set(sessionPage.items.map((item) => item.id))
        for (const id of sessions.keys()) {
          if (currentIds.has(id)) continue
          sessions.delete(id)
          events.delete(id)
          transcripts.delete(id)
          drafts.delete(id)
          draftRevisions.delete(id)
        }
      }
      const pageIds = new Set(sessionPage.items.map((item) => item.id))
      return registry().conversations.filter(
        (item) =>
          pageIds.has(item.runtimeSessionId) &&
          (listOptions.projectId === undefined || item.projectId === listOptions.projectId) &&
          (listOptions.worktreeId === undefined || item.worktreeId === listOptions.worktreeId) &&
          (listOptions.archived === undefined || item.archived === listOptions.archived)
      )
    },
    remember,
    project: registry,
    setDraft,
    draftRevision,
    createPasteBlockId,
    setDraftIfCurrent,
    switchTo: requireConversation,
    resume: (runtimeSessionId, harnessRunId) =>
      mutateSession(runtimeSessionId, 'dev.session.resumeHarness', harnessRunId),
    cancel: (runtimeSessionId, harnessRunId) =>
      mutateSession(runtimeSessionId, 'dev.session.cancelHarness', harnessRunId),
    answerApproval,
    answerQuestion,

    archive,
    unarchive,
    send,
    followUps,
    steer,
    checkpointRestore: createCheckpointRestorePort(service, scope, { now, randomId }),
    attachments: createAttachmentPort(service, scope, { now, randomId }),
    openTranscript,
  }
}
