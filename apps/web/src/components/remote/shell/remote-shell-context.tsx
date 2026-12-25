import { createContext, useContext, type Accessor } from 'solid-js'

import type { AsyncResource } from '@adea-ai/state/async-resource'
import type { RemoteConversation } from '../../../lib/remote-chat'
import type { ConversationRef, RemoteDestinationId } from '../../../lib/remote-navigation'

/** What a page tells the frame around it (see `RemotePage`). */
export type RemotePageChrome = Readonly<{
  title: string
  /** Makes the title a button, such as the agent picker's. */
  titleAction?: () => void
  /** The page this one was opened from. Its back button replaces the conversations button. */
  back?: string
  /** `fill`: the page fits the window and scrolls its own parts. */
  layout?: 'scroll' | 'fill'
  /** Phones give the page the whole screen: no top bar and no bottom bar. */
  immersive?: boolean
}>

export type RemoteShellApi = Readonly<{
  /** Opens the conversations drawer (phones and tablets; a wide window lists them in its rail). */
  openConversations: () => void
  /** Every conversation the account can open, shared by the drawer, the rail and the pages. */
  conversations: AsyncResource<RemoteConversation[]>
  refetchConversations: () => void
  /** The conversation Agents returns to. */
  lastConversation: Accessor<ConversationRef | undefined>
  /** Agents stops returning to it: it is gone, or no longer opens for this account. */
  forgetConversation: () => void
  /** Marks a destination with the accent dot, for what waits there. */
  setNavBadge: (id: RemoteDestinationId, on: boolean) => void
  /** The page on screen; `RemotePage` sets it. Returns the cleanup. */
  showPage: (chrome: RemotePageChrome) => () => void
}>

export const RemoteShellContext = createContext<RemoteShellApi>()

/** The frame's shared state, for a page inside `RemoteShell`. */
export function useRemoteShell(): RemoteShellApi {
  return useContext(RemoteShellContext)
}
