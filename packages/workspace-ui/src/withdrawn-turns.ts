import type { ApiAddressedTurn, ApiLeadTurnStatus } from '@adea-ai/api-client'
import { isLiveAddressedTurn } from '@adea-ai/data'

import { leadTurnAnswerOwed } from './lead-turn-state'

/** Waits before each further try: a turn withdrawn while it was starting has no run to stop yet. */
const RETRY_MS = [5_000, 20_000] as const
/** An older withdrawn turn this view never saw running has ended by itself. */
const RECENT_MS = 30 * 60_000

type Turn = Pick<
  ApiAddressedTurn,
  'addresserUserId' | 'createdAt' | 'id' | 'leadTurnIntentId' | 'state'
>

/**
 * Stops the runs behind this person's withdrawn turns (a newer message superseded them, or they were
 * cancelled). Adea's server cannot reach the machine a turn runs on, so the person's own window
 * passes the stop on, once per turn. A superseded turn is read first: reading a run that has finished
 * posts its answer, so nothing that was done is thrown away. The server keeps the answer of a
 * cancelled turn out of the group.
 */
export function createWithdrawnTurnStopper(options: {
  stop: (intentId: string) => Promise<ApiLeadTurnStatus>
  read: (intentId: string) => Promise<ApiLeadTurnStatus>
  /** A superseded turn's answer was posted after all. */
  answered?: () => void
  now?: () => number
  wait?: (ms: number) => Promise<void>
}) {
  const now = options.now ?? Date.now
  const wait =
    options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
  const seenLive = new Set<string>()
  const asked = new Set<string>()

  /** Posts the answer of a superseded turn's finished run; false when the run goes on. */
  async function posted(intentId: string): Promise<boolean> {
    const turn = await options.read(intentId)
    if (turn.state !== 'completed') return false
    if (leadTurnAnswerOwed(turn, now())) throw new Error('The answer was not saved yet.')
    if (turn.publishedMessageId) options.answered?.()
    return true
  }

  async function stop(intentId: string, superseded: boolean) {
    for (const delay of [...RETRY_MS, undefined]) {
      try {
        if (superseded && (await posted(intentId))) return
        const stopped = await options.stop(intentId)
        // It finished in the moment between the two.
        if (superseded && stopped.state === 'completed') await posted(intentId)
        return
      } catch {
        if (delay === undefined) return
        await wait(delay)
      }
    }
  }

  return (turns: readonly Turn[], currentUserId: string | undefined) => {
    if (!currentUserId) return
    const own = turns.filter((turn) => turn.addresserUserId === currentUserId)
    // Several requests for one message can share a run; it goes on while any of them is live.
    const running = new Set<string>()
    for (const turn of own) {
      if (!isLiveAddressedTurn(turn)) continue
      seenLive.add(turn.id)
      if (turn.leadTurnIntentId) running.add(turn.leadTurnIntentId)
    }
    for (const { createdAt, id, leadTurnIntentId: intentId, state } of own) {
      if (state !== 'superseded' && state !== 'cancelled') continue
      if (!intentId || running.has(intentId) || asked.has(intentId)) continue
      if (!seenLive.has(id) && now() - Date.parse(createdAt) > RECENT_MS) continue
      asked.add(intentId)
      const cancelled = own.some(
        (turn) => turn.leadTurnIntentId === intentId && turn.state === 'cancelled'
      )
      void stop(intentId, !cancelled)
    }
  }
}
