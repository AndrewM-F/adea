/**
 * No `server-only` marker: this module is imported by Bun-run unit tests, where
 * that package's default entry throws. The client-boundary guard keeps it out of
 * browser bundles instead.
 */
import type { WorkspaceEventDelivery, WorkspaceEventView } from '@adea-ai/db'
import { MAX_WORKSPACE_EVENT_FRAME_LENGTH } from '@adea-ai/types'

/**
 * Wire format and delivery decisions for the authenticated workspace event
 * stream. Kept apart from the route so the parts that must be deterministic —
 * what goes on the wire, when to replay, when to demand a resync, how many
 * streams one workspace may hold — are unit-testable without a server.
 */

/** Comment frame the server emits on an idle connection. */
export function heartbeatFrame(): string {
  return ': heartbeat\n\n'
}

/** Identifies an event that cannot fit on the stream without exposing its contents. */
export class WorkspaceEventFrameTooLargeError extends Error {
  constructor() {
    super('workspace event frame exceeds wire budget')
    this.name = 'WorkspaceEventFrameTooLargeError'
  }
}

/** One durable event. `id` is the opaque cursor, never the raw sequence. */
export function eventFrame(event: WorkspaceEventView, cursor: string): string {
  const payload = {
    aggregateId: event.aggregateId,
    aggregateType: event.aggregateType,
    actor: event.actor,
    eventId: event.eventId,
    eventType: event.eventType,
    occurredAt: event.occurredAt.toISOString(),
    payload: event.payload,
    schemaVersion: event.schemaVersion,
    workspaceSequence: event.workspaceSequence,
  }
  const frame = `id: ${cursor}\nevent: workspace.event\ndata: ${JSON.stringify(payload)}\n\n`
  if (frame.length > MAX_WORKSPACE_EVENT_FRAME_LENGTH) throw new WorkspaceEventFrameTooLargeError()
  return frame
}

function sequenceData(workspaceSequence: number): string {
  return Number.isSafeInteger(workspaceSequence)
    ? `{"workspaceSequence":${workspaceSequence}}`
    : JSON.stringify({ workspaceSequence })
}

function sequenceFrame(event: string, workspaceSequence: number, cursor: string): string {
  return `id: ${cursor}\nevent: ${event}\ndata: ${sequenceData(workspaceSequence)}\n\n`
}

/**
 * An event the subscriber may not see (it belongs to a members-only project
 * they are not on). Only the sequence travels, so the client advances its
 * cursor instead of reading the skipped sequence as lost history and
 * refetching everything. It reveals that something happened, which the
 * per-workspace sequence already does, and nothing about what.
 */
export function withheldFrame(workspaceSequence: number, cursor: string): string {
  return sequenceFrame('workspace.withheld', workspaceSequence, cursor)
}

/** The wire frame for one classified delivery. */
export function deliveryFrame(delivery: WorkspaceEventDelivery, cursor: string): string {
  if (delivery.kind === 'audience_changed')
    return sequenceFrame('workspace.audience_changed', delivery.workspaceSequence, cursor)
  return delivery.kind === 'withheld'
    ? withheldFrame(delivery.workspaceSequence, cursor)
    : eventFrame(delivery.event, cursor)
}

/**
 * A fresh (cursorless) subscriber's starting position: the head it will be
 * served live from, with a signed cursor for it. Carrying that cursor, the
 * client's next reconnect replays whatever it missed instead of starting
 * cursorless at a later head. Only the sequence travels, which any later frame
 * reveals too.
 */
export function positionFrame(workspaceSequence: number, cursor: string): string {
  return sequenceFrame('workspace.position', workspaceSequence, cursor)
}

export type ResyncReason =
  | 'cursor-expired'
  | 'cursor-foreign-workspace'
  | 'cursor-malformed'
  | 'cursor-unavailable'
  | 'cursor-ahead-of-head'
  | 'cursor-behind-retained-window'

export function resyncFrame(reason: ResyncReason, cursor: string): string {
  return `id: ${cursor}\nevent: resync_required\ndata: ${JSON.stringify({ reason })}\n\n`
}

/**
 * Why an open stream is ending. A revoked subscriber is told which authorization
 * changed, so a client can distinguish "reconnect" from "stop retrying".
 */
export type StreamEndReason = 'draining' | 'membership-revoked' | 'session-revoked'

export function drainingFrame(reason: StreamEndReason = 'draining'): string {
  return `event: stream_unavailable\ndata: ${JSON.stringify({ reason })}\n\n`
}

/**
 * Whether an open stream may keep delivering.
 *
 * Re-resolving the subscriber — not just re-authorizing — is what makes a
 * revoked session or device end the stream at the next check: a membership
 * lookup keyed on the principal captured at connect time would otherwise keep
 * serving a credential that no longer exists.
 */
export type StreamRevalidation =
  | Readonly<{ state: 'allowed' }>
  | Readonly<{ state: 'terminate'; reason: Exclude<StreamEndReason, 'draining'> }>

export function revalidationOutcome(
  resolution: Readonly<{ principalId: string }> | null,
  expectedPrincipalId: string,
  authorization: Readonly<{ allowed: boolean }>
): StreamRevalidation {
  if (!resolution || resolution.principalId !== expectedPrincipalId) {
    return { state: 'terminate', reason: 'session-revoked' }
  }
  if (!authorization.allowed) return { state: 'terminate', reason: 'membership-revoked' }
  return { state: 'allowed' }
}

/** Retry guidance in milliseconds: the client starts here and backs off itself. */
export const STREAM_RETRY_MS = 1_000
export const STREAM_HEARTBEAT_MS = 15_000
/** Catch-up poll interval while a stream is active (it just opened or just delivered). */
export const STREAM_POLL_MS = 1_000
/**
 * Longest catch-up poll interval an idle stream backs off to. Every poll is a database statement
 * through Hyperdrive, whose Workers Free quota (100,000 queries a day) is shared by the whole
 * account, so an open but idle client must not cost a read every few seconds all day.
 */
export const STREAM_IDLE_POLL_MAX_MS = 10_000
/** Consecutive empty polls that each add one base interval to an idle stream's delay. */
export const STREAM_IDLE_POLLS_PER_STEP = 2
/** How often the stream revalidates that the subscriber is still a member. */
export const STREAM_REAUTHORIZE_MS = 30_000
/**
 * Bytes a stream queues for a client that is not reading before it stops reading the log. One
 * page past the bound is the most it holds, so a stalled client costs a bounded amount of memory.
 */
export const STREAM_BUFFER_BYTES = 256 * 1024
/** How long a stream waits for a client that is not reading before asking it to reconnect. */
export const STREAM_STALL_MS = 60_000
/** Concurrent streams one workspace may hold, per server instance. */
export const STREAM_CONNECTION_LIMIT = 8

/**
 * Delay before the next catch-up poll. An active stream polls every `baseMs`; each
 * `pollsPerStep` consecutive empty polls add one more `baseMs`, up to `maxMs`, and any
 * delivered event resets the count. With the defaults an idle stream reaches the 10-second
 * ceiling after 90 seconds of empty polling (2 polls each at 1 through 9 seconds), so an
 * idle subscriber costs 360 poll reads an hour (it was 720 at a 5-second ceiling, and 3,600
 * at a fixed second), while a conversation that is moving stays at one second. This bounds
 * the wait before the next poll, not the time to deliver: the read, classification and
 * cursor signing come on top of it.
 */
export function idlePollDelay(
  emptyPolls: number,
  baseMs: number = STREAM_POLL_MS,
  maxMs: number = STREAM_IDLE_POLL_MAX_MS,
  pollsPerStep: number = STREAM_IDLE_POLLS_PER_STEP
): number {
  const steps = Math.floor(Math.max(0, emptyPolls) / pollsPerStep)
  return Math.min(Math.max(baseMs, maxMs), baseMs * (1 + steps))
}

export type ReplayDecision =
  | Readonly<{ mode: 'live-from-head'; from: number }>
  | Readonly<{ mode: 'replay'; from: number }>
  | Readonly<{ mode: 'resync'; reason: ResyncReason }>

/**
 * Decide where a subscriber starts.
 *
 * - no cursor: the client is opening fresh, so it gets current state (its own
 *   refetch) plus live events from the head, not the whole history;
 * - a cursor inside the retained window: replay everything after it, in order;
 * - a cursor outside it: replay cannot be proven continuous, so the client is
 *   told to resync instead of being handed a silent gap.
 */
export function decideReplay(
  requestedSequence: number | null,
  window: Readonly<{ earliest: number | null; latest: number }>
): ReplayDecision {
  if (requestedSequence === null) return { mode: 'live-from-head', from: window.latest }
  if (requestedSequence > window.latest) {
    return { mode: 'resync', reason: 'cursor-ahead-of-head' }
  }
  if (window.earliest !== null && requestedSequence < window.earliest - 1) {
    return { mode: 'resync', reason: 'cursor-behind-retained-window' }
  }
  return { mode: 'replay', from: requestedSequence }
}

/**
 * Per-workspace stream counter. Plainly instance-local: a Worker isolate cannot
 * see streams held by another isolate, so this bounds runaway reconnects from
 * one client rather than enforcing a global quota. A global limit would need
 * shared state (a Durable Object) rather than pretending this is one.
 */
export class StreamConnections {
  private readonly byWorkspace = new Map<string, number>()

  acquire(workspaceId: string): boolean {
    const open = this.byWorkspace.get(workspaceId) ?? 0
    if (open >= STREAM_CONNECTION_LIMIT) return false
    this.byWorkspace.set(workspaceId, open + 1)
    return true
  }

  release(workspaceId: string): void {
    const open = (this.byWorkspace.get(workspaceId) ?? 1) - 1
    if (open <= 0) this.byWorkspace.delete(workspaceId)
    else this.byWorkspace.set(workspaceId, open)
  }

  open(workspaceId: string): number {
    return this.byWorkspace.get(workspaceId) ?? 0
  }
}
