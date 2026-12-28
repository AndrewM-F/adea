// Voice in the conversations of Pi Roam: the host's microphone, and the reply to a spoken message.
import type { VoiceClient } from '@adea-ai/app-framework/voice'
import type { RoamEntry } from '@adea-ai/types/roam/conversation'
import {
  createContext,
  createEffect,
  onCleanup,
  untrack,
  useContext,
  type Accessor,
} from 'solid-js'

import type { VoiceReply } from '../composer-voice'
import type { RoamConversationState } from './conversation-store'

export type RoamVoice = Readonly<{
  /** Dictation. */
  client: VoiceClient | undefined
  /** Whether the host also lets a conversation run in voice mode. */
  mode: boolean
}>

const RoamVoiceContext = createContext<Accessor<RoamVoice>>(() => ({
  client: undefined,
  mode: false,
}))
export const RoamVoiceProvider = RoamVoiceContext
export const useRoamVoice = () => useContext(RoamVoiceContext)

/** A run may use tools for a while before it answers. */
const REPLY_TIMEOUT_MS = 5 * 60_000

const isSpoken = (entry: RoamEntry, words: string) =>
  entry.type === 'input' && entry.author.kind === 'person' && entry.text.trim() === words

/**
 * Waits for the answer to a spoken message: the one that ends the run which took it, never one to an
 * earlier message still being answered. Call inside the owner of one conversation; its end ends
 * every wait.
 */
export function createRoamVoiceReply(state: Accessor<RoamConversationState>): VoiceReply {
  const waits = new Set<() => void>()
  let disposed = false
  createEffect(state, () => {
    for (const check of waits) check()
  })
  onCleanup(() => {
    disposed = true
    for (const check of waits) check()
  })
  return (signal, transcript) => {
    const words = transcript.trim()
    const before = untrack(state)
    const after = before.entries.at(-1)?.id ?? 0
    const returned = new Set(before.returned?.map(({ item }) => item))
    if (signal.aborted || disposed) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      let worked = false
      const settle = (text: string | undefined) => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abandon)
        waits.delete(check)
        resolve(text)
      }
      const abandon = () => settle(undefined)
      const check = () => {
        const now = untrack(state)
        if (disposed || now.status === 'ended') return abandon()
        // A stop took it out of the queue before the agent saw it.
        if (now.returned?.some(({ item, text }) => !returned.has(item) && text.trim() === words))
          return abandon()
        const at = now.entries.findIndex((entry) => entry.id > after && isSpoken(entry, words))
        if (at < 0) return
        const last = now.entries
          .slice(at + 1)
          .findLast((entry) => entry.type === 'answer' && entry.stop !== 'toolUse')
        if (last?.type === 'answer' && (last.stop === 'stop' || last.stop === 'length'))
          return settle(
            last.parts
              .flatMap((part) => (part.type === 'text' ? [part.text] : []))
              .join('\n\n')
              .trim() || undefined
          )
        // An answer that failed is asked for again, until the run ends.
        if (now.live?.working) worked = true
        else if (last || (worked && now.live?.failure)) abandon()
      }
      const timer = setTimeout(abandon, REPLY_TIMEOUT_MS)
      signal.addEventListener('abort', abandon, { once: true })
      waits.add(check)
    })
  }
}
