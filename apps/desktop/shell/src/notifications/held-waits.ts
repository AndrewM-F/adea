// Waits for the person that began while ADEA was in front on something else. The sidebar's dot and
// the bell show them there; what is still unseen when ADEA goes to the back is told then. They are
// kept outside the Dev Runtime host, which is made again when the person signs in or out.
import {
  isDecisionKind,
  type ActivityEvent,
  type ChatNotification,
} from '@adea-ai/dev-view/chat/notifications'

import { harnessRunActivityEvent, type ActivityDelivery } from './activity-delivery'

export type HeldWait = Readonly<{
  /** Told before a question. */
  approval: boolean
  /** Whether it still waits; undefined while its account and workspace are not the ones in use. */
  waiting(): boolean | undefined
  /** Announces it; false when nothing was shown, such as a kind that was turned off. */
  tell(): boolean
}>

/** A session's wait, read from whichever Dev Runtime host is in use when it is asked about. */
export function heldRun(
  intent: ChatNotification,
  input: Readonly<{
    /** The account and workspace the wait began in. */
    scopeKey: string
    current: () => Readonly<{
      runs:
        | readonly Readonly<{ runtimeSessionId: string; state: string; turn?: string }>[]
        | undefined
      scopeKey: string
    }>
    deliver: ActivityDelivery['deliver']
  }>
): HeldWait {
  return {
    approval: intent.kind === 'awaiting_approval',
    waiting() {
      const now = input.current()
      const waits = now.runs?.some(
        (run) =>
          run.runtimeSessionId === intent.runtimeSessionId &&
          run.state === intent.kind &&
          run.turn === undefined
      )
      // Another account's host does not list the session, which says nothing about its wait.
      return waits || now.scopeKey === input.scopeKey ? waits : undefined
    },
    tell: () =>
      input
        .deliver(harnessRunActivityEvent(intent, input.current().scopeKey))
        .some(({ status }) => status === 'sent'),
  }
}

/**
 * Announces an agent's update, unless it asks something in a conversation that is not on screen
 * while ADEA is in front: that waits here until the person opens the conversation or leaves ADEA.
 */
export function announceAgentUpdate(
  event: ActivityEvent,
  waiting: () => boolean,
  input: Readonly<{
    held: Pick<HeldWaits, 'hold'>
    windowFocused: () => boolean
    /** The conversation the window in front shows, if any. */
    conversationOnScreen: () => string | undefined
    deliver: ActivityDelivery['deliver']
  }>
): void {
  const { channelId } = event.link
  if (
    !isDecisionKind(event.kind) ||
    !channelId ||
    !input.windowFocused() ||
    input.conversationOnScreen() === channelId
  ) {
    input.deliver(event)
    return
  }
  input.held.hold(channelId, {
    approval: event.kind === 'awaiting_approval',
    waiting,
    tell: () => input.deliver(event).some(({ status }) => status === 'sent'),
  })
}

export type HeldWaits = Readonly<{
  /** Holds the newest wait of one session or conversation. */
  hold(key: string, wait: HeldWait): void
  /** A window shows it now: it has been seen. */
  seen(key: string): void
  /** An ADEA window lost the focus: unless another takes it, one held wait is told. */
  windowLeft(): void
}>

/** Moving between two ADEA windows blurs one before it focuses the other. */
const WINDOW_LEFT_SETTLE_MS = 2_000
const HELD_LIMIT = 200

export function createHeldWaits(input: {
  windowFocused: () => boolean
  settleMs?: number
}): HeldWaits {
  /** Oldest first. */
  const held = new Map<string, HeldWait>()
  let leaving: ReturnType<typeof setTimeout> | undefined

  /** One notice per time ADEA is left, an approval first; the others wait for the next time. */
  function tellOne(): void {
    if (input.windowFocused()) return
    const newest = [...held].toReversed()
    for (const [key, wait] of [
      ...newest.filter(([, { approval }]) => approval),
      ...newest.filter(([, { approval }]) => !approval),
    ]) {
      try {
        const waiting = wait.waiting()
        if (waiting === undefined) continue
        held.delete(key)
        if (waiting && wait.tell()) return
      } catch {
        // The sidebar and the bell still show it.
      }
    }
  }

  return {
    hold(key, wait) {
      held.delete(key)
      held.set(key, wait)
      if (held.size > HELD_LIMIT) held.delete(held.keys().next().value!)
    },
    seen(key) {
      held.delete(key)
    },
    windowLeft() {
      clearTimeout(leaving)
      if (!held.size) return
      leaving = setTimeout(tellOne, input.settleMs ?? WINDOW_LEFT_SETTLE_MS)
      leaving.unref?.()
    },
  }
}
