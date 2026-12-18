/*
 * Sends a composed review (#395) to its session through the host's authorized
 * follow-up queue (`dev.session.followUps`, #1393): one `enqueue` of one
 * bounded message to one session generation, then, only when the host says
 * the agent is waiting and the review is at the head of the queue, one
 * explicit `deliver`. There is no PTY fallback, no retry of an ambiguous
 * delivery and no second target: a refusal names the session it was for and
 * the notes stay in the draft.
 *
 * The host's enqueue acknowledgement is what clears the sent notes: from then
 * on the review lives in that session's queue, where Chat shows it and the
 * person can send or remove it like any queued follow-up.
 */
import type { FollowUpQueueSnapshot } from '@adea-ai/types/dev-runtime-follow-ups'

import type { FollowUpIdentity, FollowUpQueuePort } from '../chat/model/follow-ups'

export type ReviewSendOutcome =
  /** The agent's input accepted the bytes (not: the agent acted on them). */
  | Readonly<{ kind: 'delivered'; messageId: string }>
  /** The host holds the review in the session's queue; it was not handed over yet. */
  | Readonly<{
      kind: 'queued'
      messageId: string
      why: 'busy' | 'behind' | 'unavailable' | 'deliver_failed'
    }>
  /** Nothing was enqueued (or it cannot be shown that anything was); keep the notes. */
  | Readonly<{ kind: 'failed'; code?: string; message: string }>

function errorCode(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : 'The session did not take the review.'
}

/** Codes after which the host certainly applied nothing. */
const DEFINITE_REFUSALS = new Set([
  'stale_generation',
  'stale_version',
  'unsupported_capability',
  'capability_unavailable',
  'capability_denied',
  'unauthorized',
  'channel_unauthorized',
  'not_found',
  'identity_mismatch',
  'limit_exceeded',
  'invalid_state',
  'invalid_request',
  'idempotency_conflict',
])

/** How long one queue command may take before the send gives up on its answer. */
export const REVIEW_SEND_TIMEOUT_MS = 15_000

/**
 * `promise`, or a refusal once `ms` passed without an answer: a host that never answers ended a
 * Send review with no word at all (omarchy device run, Dec 18). The command may still apply; the
 * callers below treat a timeout as an unknown outcome, never as a refusal.
 */
function bounded<T>(promise: Promise<T>, ms: number | undefined): Promise<T> {
  if (ms === undefined) return promise
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          Object.assign(new Error('The session did not answer in time.'), { code: 'timeout' })
        ),
      ms
    )
  })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}

function holds(snapshot: FollowUpQueueSnapshot, messageId: string): boolean {
  return snapshot.items.some((item) => item.id === messageId)
}

export async function sendReview(input: {
  port: FollowUpQueuePort
  identity: FollowUpIdentity
  text: string
  messageId: string
  idempotencyKey: string
  /** Bounds each queue command; absent, the port's own bounds hold. */
  timeoutMs?: number
}): Promise<ReviewSendOutcome> {
  const { identity, messageId } = input
  const port: FollowUpQueuePort = {
    ...input.port,
    read: (who) => bounded(input.port.read(who), input.timeoutMs),
    enqueue: (who, request) => bounded(input.port.enqueue(who, request), input.timeoutMs),
    deliver: (who, request) => bounded(input.port.deliver(who, request), input.timeoutMs),
  }
  let snapshot: FollowUpQueueSnapshot
  try {
    snapshot = await port.read(identity)
  } catch (error) {
    return {
      kind: 'failed',
      ...(errorCode(error) ? { code: errorCode(error)! } : {}),
      message: errorText(error),
    }
  }
  try {
    snapshot = await port.enqueue(identity, {
      expectedVersion: snapshot.version,
      messageId,
      text: input.text,
      idempotencyKey: input.idempotencyKey,
    })
  } catch (error) {
    const code = errorCode(error)
    if (code && DEFINITE_REFUSALS.has(code))
      return { kind: 'failed', code, message: errorText(error) }
    // An unknown outcome (timeout, lost answer): the host may have applied it.
    // Only a fresh read that lists this message counts as acknowledgement.
    try {
      const after = await port.read(identity)
      if (!holds(after, messageId))
        return {
          kind: 'failed',
          ...(code ? { code } : {}),
          message: errorText(error),
        }
      snapshot = after
    } catch {
      return {
        kind: 'failed',
        ...(code ? { code } : {}),
        message: errorText(error),
      }
    }
  }
  if (!holds(snapshot, messageId))
    return {
      kind: 'failed',
      message: 'The session’s queue did not list the review.',
    }
  const head = snapshot.items[0]
  if (snapshot.delivery !== 'ready')
    return {
      kind: 'queued',
      messageId,
      why: snapshot.delivery === 'busy' ? 'busy' : 'unavailable',
    }
  if (head?.id !== messageId || head.state !== 'queued')
    return { kind: 'queued', messageId, why: 'behind' }
  try {
    const delivered = await port.deliver(identity, {
      expectedVersion: snapshot.version,
      idempotencyKey: `${input.idempotencyKey}-deliver`.slice(0, 128),
    })
    if (
      delivered.lastDelivery?.messageId === messageId &&
      delivered.lastDelivery.status === 'accepted'
    )
      return { kind: 'delivered', messageId }
    return holds(delivered, messageId)
      ? { kind: 'queued', messageId, why: 'deliver_failed' }
      : { kind: 'delivered', messageId }
  } catch {
    return { kind: 'queued', messageId, why: 'deliver_failed' }
  }
}

/** What the person is told, worded so it never claims the agent read it. */
export function reviewOutcomeText(
  outcome: ReviewSendOutcome,
  title: string,
  count: number
): string {
  const notes = `${count} ${count === 1 ? 'note' : 'notes'}`
  switch (outcome.kind) {
    case 'delivered':
      return `Sent ${notes} to ${title}.`
    case 'queued':
      return outcome.why === 'busy'
        ? `Queued ${notes} for ${title}. Send it from the session’s follow-ups when the agent is waiting.`
        : outcome.why === 'behind'
          ? `Queued ${notes} for ${title} behind earlier follow-ups.`
          : outcome.why === 'deliver_failed'
            ? `Queued ${notes} for ${title}, but it was not handed over. Send it from the session’s follow-ups.`
            : `Queued ${notes} for ${title}. The agent can’t take messages right now.`
    case 'failed':
      return `Review not sent to ${title}: ${outcome.message}`
  }
}
