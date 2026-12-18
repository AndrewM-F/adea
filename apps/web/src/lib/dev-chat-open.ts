// Where Dev chat shows a conversation it launched or opened (adea#399, adea#402).
import type { ChatConversation } from '@adea-ai/dev-view/chat'

export type ChatOpenTarget = Readonly<{
  runtimeSessionId: string
  /** Draws and selects another session at once, before the projection lists it. */
  openSession?(conversation: ChatConversation): void
}>

/**
 * Shows `conversation`. Another session than the chat's own (a switch's, a fork's, a comparison
 * candidate's) is opened through the Dev view, which draws it before the projection lists it: a
 * bare selection of a session the projection did not list yet left the chat it came from on
 * screen. The chat's own session (a launch or restart in place) is only selected.
 */
export function showChatConversation(
  target: ChatOpenTarget,
  conversation: ChatConversation,
  select: (conversation: ChatConversation) => void
): void {
  if (conversation.runtimeSessionId !== target.runtimeSessionId && target.openSession)
    target.openSession(conversation)
  else select(conversation)
}
