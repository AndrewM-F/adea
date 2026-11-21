import { createContext, useContext } from 'solid-js'
import type { JSX } from '@solidjs/web'

/**
 * The host's read-aloud action for a finished agent reply (Dev View chat transcripts). Dev View
 * has no voice client of its own: the host that has one provides this, and a transcript without it
 * offers no read-aloud action.
 */
export type ChatReadAloud = (text: () => string) => JSX.Element

// A Solid 2 context with an `undefined` default throws when read without a provider; `null` is a
// value, so a transcript outside a host with voice reads "no read aloud".
export const ChatReadAloudContext = createContext<ChatReadAloud | null>(null)

export const useChatReadAloud = (): ChatReadAloud | undefined =>
  useContext(ChatReadAloudContext) ?? undefined
