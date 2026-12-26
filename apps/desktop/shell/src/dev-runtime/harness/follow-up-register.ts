// #1393: the existing M10 session capability admits every queue action. No UI
// callback, PTY readiness guess, or enqueue-time authority drives later sends.
import { createHash } from 'node:crypto'
import type {
  HarnessRun,
  RuntimeSession,
  Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import type { ChannelAuthority } from '../channel/authority'
import { ACP_PROMPT_IMAGE, type AcpLane } from './acp-lane'
import { EVENT_PAGE_MAX, type SessionEventLog } from './events'
import type { RunHistoryStore } from './runs'
import { RUN_ACTIVE_STATES } from './status'
import { createFollowUpQueue, type FollowUpAttachmentReader } from './follow-ups'
import type { FirstReplyRecorder } from '../../../../../../packages/types/src/first-reply-latency'
import { sameScope } from '../../../../../../packages/types/src/dev-runtime-scope'

/** The delivery binding of a run that takes follow-ups typed into its terminal. */
const TYPED_BINDING = 'terminal:'

function queueSourceEventId(payload: {
  runtimeSessionId: string
  generation: number
  version: number
}): string {
  return `host:queue:${createHash('sha256')
    .update(JSON.stringify([payload.runtimeSessionId, payload.generation, payload.version]))
    .digest('hex')}`
}

export function registerFollowUpQueue(input: {
  authority: ChannelAuthority
  scope: Scope
  dataDir: string
  resolveSession: (id: string) => RuntimeSession | undefined
  runs: RunHistoryStore
  events: SessionEventLog
  lane: AcpLane
  structuredDelivery: boolean
  /**
   * #395: types a message into the agent TUI of a run launched in a terminal, the one way such a
   * run takes a follow-up (it has no structured lane). Absent on hosts without a terminal runtime.
   */
  typedDelivery?: Readonly<{
    alive: (terminalId: string, generation: number | undefined) => boolean | undefined
    deliver: (request: {
      runtimeSessionId: string
      terminalId: string
      terminalGeneration: number
      text: string
    }) => Promise<{ ok: true; bytes: number } | { ok: false; code: string; message: string }>
  }>
  readAttachments?: () => FollowUpAttachmentReader | undefined
  /** Times each warm structured turn from its handoff (adea#449); see first-reply.ts. */
  firstReply?: FirstReplyRecorder
  familyOf?: (installationId: string) => string | undefined
  /**
   * Records a message handed to the structured lane as the run's `turn.user_input`. A message typed
   * into a terminal is not recorded here: the harness's own session log reports it.
   */
  recordDelivered: (delivered: {
    session: RuntimeSession
    run: HarnessRun
    messageId: string
    text: string
    bytes: number
    acpConnectionId: string
    acpConnectionGeneration: number
  }) => void
}) {
  /**
   * The terminal a run's agent TUI takes typed follow-ups in, as the delivery binding names it:
   * only a run that has no structured lane, runs in its own live terminal, and is the session's.
   */
  const typedBinding = (run: HarnessRun | undefined): string | undefined => {
    const typed = input.typedDelivery
    if (!typed || !run || run.alongside === true) return undefined
    if (run.terminalId === undefined || run.terminalGeneration === undefined) return undefined
    if (typed.alive(run.terminalId, run.terminalGeneration) !== true) return undefined
    return `${TYPED_BINDING}${run.terminalGeneration}:${run.terminalId}`
  }
  const readAttachments = input.readAttachments
  const queue = createFollowUpQueue({
    dataDir: input.dataDir,
    scope: input.scope,
    ...(readAttachments
      ? {
          attachments: (binding, ids) => {
            const reader = readAttachments()
            if (!reader)
              throw {
                code: 'capability_unavailable',
                retryable: false,
                message: 'chat attachments are unavailable on this host',
              }
            return reader(binding, ids)
          },
        }
      : {}),
    resolve: (id) => {
      const session = input.resolveSession(id)
      if (!session)
        throw { code: 'not_found', retryable: false, message: 'runtime session not found' }
      if (
        session.scope.accountId !== input.scope.accountId ||
        session.scope.workspaceId !== input.scope.workspaceId ||
        session.scope.runtimeNodeId !== input.scope.runtimeNodeId
      )
        throw {
          code: 'channel_unauthorized',
          retryable: false,
          message: 'follow-up session belongs to another scope',
        }
      const candidate = session.activeHarnessRunId
        ? input.runs.get(session.activeHarnessRunId)
        : undefined
      // Run and session generations advance independently. The canonical
      // active-run pointer binds them; the request fences the session below.
      const run =
        candidate &&
        candidate.runtimeSessionId === session.id &&
        sameScope(candidate.scope, session.scope) &&
        RUN_ACTIVE_STATES.includes(candidate.state)
          ? candidate
          : undefined
      const connection = input.lane.readyFor(id)
      // A run with no structured lane takes the message typed into its TUI (#395).
      const typed = connection === undefined ? typedBinding(run) : undefined
      if (typed)
        return {
          generation: session.generation,
          archived: session.archived,
          runId: run!.id,
          runVersion: run!.version,
          state: run!.state,
          deliverySupported: true,
          deliveryBinding: typed,
          imageDelivery: false,
        }
      return {
        generation: session.generation,
        archived: session.archived,
        ...(run ? { runId: run.id, runVersion: run.version, state: run.state } : {}),
        deliverySupported:
          input.structuredDelivery &&
          connection !== undefined &&
          run !== undefined &&
          connection.harnessInstallationId === run.installationId,
        ...(connection ? { deliveryBinding: `${connection.id}:${connection.generation}` } : {}),
        ...(connection
          ? { imageDelivery: connection.negotiatedCapabilities.includes(ACP_PROMPT_IMAGE) }
          : {}),
      }
    },
    isPublished: (payload) => {
      // Quarantine is per exact generation, not every queue in the workspace.
      // Capture an upper bound and inspect all retained pages, never just 500.
      const through = BigInt(
        input.events.latestSequence(payload.runtimeSessionId, payload.generation)
      )
      const sourceEventId = queueSourceEventId(payload)
      let fromSequence = '0'
      while (BigInt(fromSequence) <= through) {
        const page = input.events.read(payload.runtimeSessionId, {
          generation: payload.generation,
          fromSequence,
          limit: EVENT_PAGE_MAX,
        })
        for (const event of page) {
          if (BigInt(event.seq) > through) return false
          if (
            event.runtimeSessionId === payload.runtimeSessionId &&
            event.generation === payload.generation &&
            event.source === 'host' &&
            event.kind === 'queue.updated' &&
            event.confidence === 'authoritative' &&
            event.classification === 'workspace_metadata' &&
            event.sourceEventId === sourceEventId &&
            JSON.stringify(event.payload) === JSON.stringify(payload)
          )
            return true
        }
        if (page.length < EVENT_PAGE_MAX) return false
        fromSequence = (BigInt(page.at(-1)!.seq) + 1n).toString()
      }
      return false
    },
    publish: (payload) => {
      input.events.append({
        runtimeSessionId: payload.runtimeSessionId,
        generation: payload.generation,
        kind: 'queue.updated',
        source: 'host',
        confidence: 'authoritative',
        classification: 'workspace_metadata',
        payload,
        sourceEventId: queueSourceEventId(payload),
      })
    },
    deliver: async ({
      runtimeSessionId,
      generation,
      runId,
      messageId,
      text,
      images,
      signal,
      deliveryBinding,
    }) => {
      if (signal.aborted) return { ok: false }
      const lane = input.lane.readyFor(runtimeSessionId)
      const run = input.runs.get(runId)
      const session = input.resolveSession(runtimeSessionId)
      if (deliveryBinding?.startsWith(TYPED_BINDING)) {
        if (
          lane ||
          !input.typedDelivery ||
          !run ||
          run.runtimeSessionId !== runtimeSessionId ||
          run.state !== 'awaiting_input' ||
          session?.activeHarnessRunId !== runId ||
          session.generation !== generation ||
          typedBinding(run) !== deliveryBinding
        )
          return { ok: false }
        const typed = await input.typedDelivery.deliver({
          runtimeSessionId,
          terminalId: run.terminalId!,
          terminalGeneration: run.terminalGeneration!,
          text,
        })
        return { ok: typed.ok }
      }
      if (
        !lane ||
        !input.structuredDelivery ||
        !run ||
        run.runtimeSessionId !== runtimeSessionId ||
        run.state !== 'awaiting_input' ||
        session?.activeHarnessRunId !== runId ||
        session.generation !== generation ||
        lane.harnessInstallationId !== run.installationId ||
        deliveryBinding !== `${lane.id}:${lane.generation}`
      )
        return { ok: false }
      // A warm turn: the live connection already holds placement, sign-in and the checkout.
      try {
        input.firstReply?.begin(runtimeSessionId, {
          start: 'warm',
          checkout: 'existing',
          host: 'local',
          route: 'unknown',
          harness: input.familyOf?.(run.installationId) ?? 'unknown',
          ...(run.modelId !== undefined ? { model: run.modelId } : {}),
        })
      } catch {
        // A model id that is not one is left out of timing, never a reason to refuse delivery.
      }
      for (const phase of [
        'accepted',
        'placement_ready',
        'worktree_ready',
        'harness_ready',
      ] as const)
        input.firstReply?.mark(runtimeSessionId, phase)
      const result = await input.lane.deliverPrompt({
        acpConnectionId: lane.id,
        expectedGeneration: lane.generation,
        runtimeSessionId,
        harnessRunId: runId,
        prompt: text,
        ...(images && images.length > 0 ? { images } : {}),
        signal,
      })
      if (!result.ok) input.firstReply?.fail(runtimeSessionId, result.code, 'harness_ready')
      if (!result.ok || result.bytes !== new TextEncoder().encode(text).byteLength)
        return { ok: false }
      input.recordDelivered({
        session,
        run,
        messageId,
        text,
        bytes: result.bytes,
        acpConnectionId: lane.id,
        acpConnectionGeneration: lane.generation,
      })
      return { ok: true }
    },
  })
  input.authority.registerCommandProvider('dev.session.followUps', (command, identity) => {
    if (
      command.scope.accountId !== input.scope.accountId ||
      command.scope.workspaceId !== input.scope.workspaceId ||
      command.scope.runtimeNodeId !== input.scope.runtimeNodeId
    )
      throw {
        code: 'channel_unauthorized',
        retryable: false,
        message: 'follow-up scope is not authorized',
      }
    // decodeDevCommand at the gate binds body session/generation to the
    // runtime_session resource; the queue repeats live generation after awaits.
    return queue.execute(command.body as Parameters<typeof queue.execute>[0], {
      idempotencyKey: command.idempotencyKey,
      authorize: () => input.authority.reauthorizeCommand(command, identity),
    })
  })
  return queue
}
