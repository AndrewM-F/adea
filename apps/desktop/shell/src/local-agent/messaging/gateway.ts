// The shared gateway for Slack and Discord (Telegram keeps its proven path in connector.ts). It
// keeps three things apart: the current authorized binding and its revision, the receipt of each
// provider message, and the conversation and reply target fixed when that message was admitted.
// Ingress fails closed: unknown or revoked bindings, another team, another conversation or
// another sender are dropped before anything is recorded.
import { setTimeout } from 'node:timers/promises'

import type { LocalAgentStore } from '../store'
import { ChannelError, type ChannelTransport } from './channel-transport'
import type { ChannelBinding, ChannelDelivery, ChannelEvent, MessagingActivity } from './contract'

const MESSAGE_MAX_AGE_MS = 60 * 60 * 1000
const PAIRING_MAX_AGE_MS = 10 * 60 * 1000
/** Settled receipts are kept this long so a late provider retry still finds its duplicate. */
const RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000

export type GatewayMessage = Readonly<{ messageId: string; text?: string }>

type GatewayResult =
  | Readonly<{ state: 'answer'; text: string }>
  | Readonly<{ state: 'offline' }>
  | Readonly<{ state: 'waiting_for_reply' }>
  | Readonly<{ state: 'policy_blocked' }>
  /** The agent has no model to answer with. `expired`: this message can no longer be answered. */
  | Readonly<{ state: 'model_needed'; expired: boolean }>
  /** The message waited too long to start; a later one can still be answered. */
  | Readonly<{ state: 'expired' }>

type GatewayOptions = Readonly<{
  store: LocalAgentStore
  binding: (id: string) => ChannelBinding | undefined
  eligible: (agentId: string) => boolean
  activity: (id: string, state: MessagingActivity) => void
  digest: (code: string) => string
  run: (
    binding: ChannelBinding,
    message: GatewayMessage,
    signal: AbortSignal
  ) => Promise<GatewayResult>
  now: () => number
}>

const failureActivity = (code: ChannelError['code']): MessagingActivity =>
  code === 'refused' ? 'provider_refused' : code === 'unavailable' ? 'offline' : code

/** Why a bot could not be reached or used; each is over once the provider takes it again. */
const UNREACHED: ReadonlySet<MessagingActivity | undefined> = new Set<MessagingActivity>([
  'offline',
  'rate_limited',
  'token_rejected',
  'polling_conflict',
  'missing_scopes',
  'public_bot',
])

/** What a connection reads as once its provider answers, when it still shows why it could not. */
export function reachedActivity(
  shown: MessagingActivity | undefined,
  row: Readonly<{ post: boolean; provedAt: number | null }>,
  paired: boolean
): MessagingActivity | undefined {
  if (!UNREACHED.has(shown)) return undefined
  if (!row.post) return 'paused'
  if (!paired) return 'waiting_for_pairing'
  return row.provedAt ? 'ready' : 'waiting_for_reply'
}

/** Runs one Slack or Discord binding until it is stopped, revoked or its credentials fail. */
export async function runChannelBinding(
  id: string,
  api: ChannelTransport,
  options: GatewayOptions,
  signal: AbortSignal
) {
  const { store, binding, activity, now } = options
  // Text read in this session, by message ID. Nothing a person wrote is written to disk here;
  // after a restart catch-up reads it again from the provider.
  const texts = new Map<string, ChannelEvent>()

  function save(row: ChannelBinding) {
    store.updateMessagingChannelBinding(row)
  }

  function settle(
    delivery: Pick<ChannelDelivery, 'messageId'>,
    state: MessagingActivity | null,
    sent = false
  ) {
    const row = binding(id)
    texts.delete(delivery.messageId)
    if (!row) return
    store.transaction(() => {
      store.saveChannelDeliveryState(id, delivery.messageId, sent ? 'sent' : 'settled')
      const cursor =
        row.cursor === null || api.compare(delivery.messageId, row.cursor) > 0
          ? delivery.messageId
          : row.cursor
      save({ ...row, cursor, provedAt: sent ? now() : row.provedAt })
      if (state) activity(id, state)
    })
  }

  /** Records one inbound event, once. Returns true when there is a reply to work on. */
  function admit(event: ChannelEvent): boolean {
    const row = binding(id)
    if (!row || !row.read || !options.eligible(row.agentId) || event.provider !== row.provider)
      return false
    // Slack events from any other workspace fail closed, whatever they say.
    if (row.teamId !== null && event.teamId !== row.teamId) return false
    const age = now() - event.sentAt
    const base = {
      bindingId: id,
      messageId: event.messageId,
      eventId: event.eventId,
      conversationId: event.conversationId,
      senderId: event.senderId,
      replyTarget: event.threadId,
      admittedAt: now(),
    }
    if (!row.conversationId) {
      if (
        now() - row.createdAt <= PAIRING_MAX_AGE_MS &&
        age >= -30_000 &&
        event.sentAt + 1000 > row.createdAt &&
        row.pairingDigest !== null &&
        event.text !== undefined &&
        options.digest(event.text.trim()) === row.pairingDigest
      ) {
        store.transaction(() => {
          const paired: ChannelBinding = {
            ...row,
            conversationId: event.conversationId,
            senderId: event.senderId,
            pairingDigest: null,
            revision: row.revision + 1,
            cursor: event.messageId,
          }
          save(paired)
          // The pairing message itself is settled, so a provider retry of it is a duplicate.
          store.admitChannelDelivery({
            ...base,
            bindingRevision: paired.revision,
            state: 'settled',
          })
          activity(id, 'waiting_for_reply')
        })
      }
      return false
    }
    if (event.conversationId !== row.conversationId || event.senderId !== row.senderId) return false
    const existing = store.channelDelivery(id, event.messageId)
    if (existing) {
      // A retry, or the same message read back after a restart: keep its text for the one reply.
      if (existing.state === 'received' && event.text) texts.set(event.messageId, event)
      return existing.state === 'received'
    }
    const closed = (state: MessagingActivity) => {
      store.transaction(() => {
        store.admitChannelDelivery({ ...base, bindingRevision: row.revision, state: 'settled' })
        activity(id, state)
      })
      return false
    }
    if (
      age < -30_000 ||
      age >= MESSAGE_MAX_AGE_MS ||
      event.sentAt + 1000 <= (row.acceptAfter ?? row.createdAt)
    )
      return closed('expired')
    if (!event.text) return closed('attachment_unsupported')
    if (!row.post) return closed('paused')
    if (!store.admitChannelDelivery({ ...base, bindingRevision: row.revision, state: 'received' }))
      return false
    texts.set(event.messageId, event)
    return true
  }

  /** Works through admitted messages in order. Returns false when the host asked to wait. */
  async function drain(work: AbortSignal): Promise<boolean> {
    for (const delivery of store.openChannelDeliveries(id)) {
      work.throwIfAborted()
      if (delivery.state === 'sending') {
        // A crash or lost answer during a send leaves an unknown outcome. Never post it again.
        settle(delivery, 'delivery_uncertain')
        continue
      }
      const event = texts.get(delivery.messageId)
      if (!event?.text) {
        settle(delivery, 'expired')
        continue
      }
      const row = binding(id)
      if (!row?.read || !options.eligible(row.agentId)) return true
      if (!row.post) {
        settle(delivery, 'paused')
        continue
      }
      // Checked before the turn too: a message that waited out the host must not run now.
      if (now() - event.sentAt >= MESSAGE_MAX_AGE_MS) {
        settle(delivery, 'expired')
        continue
      }
      const result = await options.run(
        row,
        { messageId: delivery.messageId, text: event.text },
        work
      )
      work.throwIfAborted()
      const latest = binding(id)
      if (!latest?.read || !options.eligible(latest.agentId)) return true
      if (!latest.post) {
        settle(delivery, 'paused')
        continue
      }
      // The reply goes only where the message came from, at the revision it was admitted under.
      if (
        latest.revision !== delivery.bindingRevision ||
        latest.conversationId !== delivery.conversationId ||
        latest.senderId !== delivery.senderId
      ) {
        settle(delivery, 'policy_blocked')
        continue
      }
      if (result.state === 'offline' || result.state === 'waiting_for_reply') {
        activity(id, result.state)
        return false
      }
      if (result.state === 'model_needed' && !result.expired) {
        activity(id, 'model_needed')
        return false
      }
      if (result.state !== 'answer') {
        settle(delivery, result.state)
        continue
      }
      if (now() - event.sentAt >= MESSAGE_MAX_AGE_MS) {
        settle(delivery, 'expired')
        continue
      }
      store.saveChannelDeliveryState(id, delivery.messageId, 'sending')
      try {
        await api.reply(
          {
            conversationId: delivery.conversationId,
            messageId: delivery.messageId,
            threadId: delivery.replyTarget,
          },
          result.text,
          `${latest.revision}:${delivery.messageId}`,
          work
        )
      } catch (error) {
        if (work.aborted) return true
        if (error instanceof ChannelError && error.code === 'rate_limited') {
          store.saveChannelDeliveryState(id, delivery.messageId, 'received')
          throw error
        }
        const code = error instanceof ChannelError ? error.code : 'unavailable'
        settle(
          delivery,
          code === 'refused'
            ? 'provider_refused'
            : code === 'token_rejected'
              ? 'token_rejected'
              : 'delivery_uncertain'
        )
        continue
      }
      settle(delivery, 'ready', true)
    }
    return true
  }

  const expected = binding(id)
  if (!expected) return
  const account = await api.verify(signal)
  // The token must still belong to the same bot in the same team it was paired with.
  if (account.id !== expected.account.id || account.teamId !== expected.teamId) {
    activity(id, 'token_rejected')
    return
  }
  store.pruneChannelDeliveries(id, now() - RECEIPT_RETENTION_MS)
  let caughtUp = false
  // Where the messages a connection may have missed start; kept until they were read back.
  let missedFrom: string | null = null
  while (!signal.aborted) {
    const latest = binding(id)
    if (!latest?.read || !options.eligible(latest.agentId)) break
    const pairingLeft = latest.conversationId
      ? Infinity
      : latest.createdAt + PAIRING_MAX_AGE_MS - now()
    if (pairingLeft <= 0) {
      activity(id, 'expired')
      break
    }
    const session = new AbortController()
    const work = AbortSignal.any([signal, session.signal])
    let timedOut = false
    const pairingTimer =
      pairingLeft === Infinity
        ? undefined
        : globalThis.setTimeout(() => {
            timedOut = true
            session.abort()
          }, pairingLeft)
    // A message admitted while the worker is busy marks more work, so it is never missed.
    let pending = false
    let wake: (() => void) | undefined
    const nudge = () => {
      pending = true
      const next = wake
      wake = undefined
      next?.()
    }
    let listening: Promise<void> | undefined
    let unread: unknown
    const readBack = async (conversationId: string, after: string) => {
      for (const event of await api.history(conversationId, after, work)) admit(event)
    }
    try {
      if (!caughtUp && latest.conversationId && latest.cursor) {
        // Power loss or a dropped connection: read what arrived meanwhile, then dedupe it.
        missedFrom ??= latest.cursor
        await readBack(latest.conversationId, missedFrom)
      }
      caughtUp = true
      listening = api.listen(
        (event) => {
          if (admit(event)) nudge()
        },
        work,
        () => {
          // Sent after the read above but before this connection was up: nothing else brings it.
          if (!latest.conversationId || missedFrom === null) return
          readBack(latest.conversationId, missedFrom).then(
            () => {
              missedFrom = null
              nudge()
            },
            (error: unknown) => {
              unread = error
              session.abort()
            }
          )
        }
      )
      const ended = listening.then(
        () => session.abort(),
        () => session.abort()
      )
      work.addEventListener('abort', nudge, { once: true })
      const reached = reachedActivity(
        store.messagingActivity(id),
        latest,
        latest.conversationId !== null
      )
      if (reached) activity(id, reached)
      while (!work.aborted) {
        pending = false
        if (!(await drain(work))) {
          await setTimeout(2000, undefined, { signal: work }).catch(() => undefined)
          continue
        }
        if (work.aborted) break
        if (!pending) await new Promise<void>((resolve) => (wake = resolve))
      }
      await ended
      await listening
      // The provider closed the connection: anything sent during the gap is read back.
      caughtUp = false
      if (!signal.aborted) await setTimeout(1000, undefined, { signal })
    } catch (thrown) {
      session.abort()
      if (signal.aborted) return
      caughtUp = false
      // The worker stops when the connection ends; the connection's own outcome is what counts.
      const error =
        unread ??
        (thrown instanceof Error && thrown.name === 'AbortError' && listening
          ? await listening.then(
              () => undefined,
              (failure: unknown) => failure
            )
          : thrown)
      if (
        error === undefined ||
        (error instanceof Error && error.name === 'AbortError' && !timedOut)
      ) {
        await setTimeout(1000, undefined, { signal })
        continue
      }
      if (error instanceof ChannelError) {
        switch (error.code) {
          case 'token_rejected':
          case 'missing_scopes':
          case 'public_bot':
          case 'refused':
            activity(id, failureActivity(error.code))
            return
          case 'rate_limited':
            activity(id, 'rate_limited')
            await setTimeout(Math.min(2_147_000, error.retryAfterSeconds) * 1000, undefined, {
              signal,
            })
            continue
        }
      }
      // Pairing ran out while listening: the loop head records it.
      if (timedOut) continue
      activity(id, 'offline')
      await setTimeout(5000, undefined, { signal })
    } finally {
      session.abort()
      if (pairingTimer) clearTimeout(pairingTimer)
    }
  }
}
