// Voice mode's opening fence. App Framework's conversation (0.59.1) opens in two awaited steps,
// the microphone permission and then `converse()` registration, and its `stop()` does not reach
// an open that is still waiting on either. This fence gives every opening a generation: Stop,
// Escape, a conversation change or the composer going away bump it, and a step that completes
// for an older generation is refused (permission) or closed (a conversation handle), so nothing
// stale starts listening or publishes its events.
import type { VoiceClient, VoiceConversation } from '@adea-ai/app-framework/voice'

type Converse = NonNullable<VoiceClient['converse']>

/** Read by the conversation as `cancelled`: it settles back to off without an error. */
function staleOpening() {
  const error = new Error('Voice mode ended before it started.')
  error.name = 'AbortError'
  return error
}

export type VoiceModeFence = Readonly<{
  /** The client the conversation is built on: permission and `converse()` checked against the fence. */
  client: (client: VoiceClient | undefined) => VoiceClient | undefined
  /** The conversation the controls use: Start, Stop and Escape move the fence. */
  conversation: (conversation: VoiceConversation) => VoiceConversation
  /** Ends whatever is opening or open now (the conversation changed or went away). */
  end: () => void
}>

export function createVoiceModeFence(): VoiceModeFence {
  // Bumped by every opening and every end; `opening` is the generation the current open belongs to.
  let generation = 0
  let endEpoch = 0
  let opening: number | undefined
  let pendingOpen: Promise<void> | undefined
  const current = (mine: number | undefined) => mine !== undefined && mine === generation

  const client = (inner: VoiceClient | undefined): VoiceClient | undefined => {
    if (!inner) return undefined
    const permission: VoiceClient['permission'] = async (request) => {
      const mine = opening
      if (!current(mine)) throw staleOpening()
      const result = await inner.permission(request)
      if (!current(mine)) throw staleOpening()
      return result
    }
    const converse: Converse = async (options) => {
      const mine = opening
      if (!current(mine) || !inner.converse) throw staleOpening()
      const handle = await inner.converse({
        ...options,
        // Events of an ended opening never reach the conversation.
        onEvent: (event) => {
          if (current(mine)) options.onEvent(event)
        },
      })
      if (!current(mine)) {
        void handle.cancel().catch(() => undefined)
        throw staleOpening()
      }
      return handle
    }
    // A view over the client, not a copy: every other member is the client's own.
    return new Proxy(inner, {
      get(target, key) {
        if (key === 'permission') return permission
        if (key === 'converse') return target.converse ? converse : undefined
        const value: unknown = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
  }

  const end = () => {
    endEpoch++
    generation++
  }

  const conversation = (inner: VoiceConversation): VoiceConversation => {
    // An open waits out one still settling, so its generation is the only one in flight.
    const opened = async (run: () => Promise<void>) => {
      const intentEpoch = endEpoch
      if (inner.state() !== 'off') return run()
      for (let preceding = pendingOpen; preceding; preceding = pendingOpen) {
        await preceding.catch(() => undefined)
        if (intentEpoch !== endEpoch) return
      }
      if (inner.state() !== 'off') return run()
      opening = ++generation
      const attempt = run()
      pendingOpen = attempt
      try {
        await attempt
      } finally {
        if (pendingOpen === attempt) pendingOpen = undefined
      }
    }
    return {
      mode: inner.mode,
      state: inner.state,
      heard: inner.heard,
      error: inner.error,
      unavailable: inner.unavailable,
      checked: inner.checked,
      metrics: inner.metrics,
      blocked: inner.blocked,
      hear: () => inner.hear(),
      start: () => opened(() => inner.start()),
      talk: () => opened(() => inner.talk()),
      release: () => inner.release(),
      stop: () => {
        end()
        return inner.stop()
      },
    }
  }

  return { client, conversation, end }
}
