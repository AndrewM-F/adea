import type { ChatConversation } from './model'
import type { ChatInputAuthority } from './chat-composer'

/**
 * A session started in a terminal runs its CLI there and nowhere else: chat says so, instead of a
 * "preparing" that never ends, and points at the terminal.
 */
export const CHAT_TERMINAL_SESSION_REASON =
  'This session runs in the terminal. Show it as a terminal to type to it.'

export function chatComposerDisabledReason(props: {
  conversation: ChatConversation
  authority: ChatInputAuthority
  connected: boolean
  awaitingApproval: boolean
  /** The session's harness runs as a CLI in a terminal: chat has no driver to send through. */
  runsInTerminal?: boolean
  /**
   * Chat drives the CLI in the session's terminal itself (Chat UI for any CLI): a message is typed
   * into it, so the session's lifecycle and transcript stream do not gate the composer.
   */
  drivesTerminal?: boolean
  /**
   * The session's harness ended and chat can start it again: a message starts the same harness in
   * the same session and hands it the message, so the ended lifecycle does not lock the composer.
   */
  restartsOnSend?: boolean
}): string | undefined {
  if (props.conversation.archived) return 'This conversation is archived.'
  if (props.runsInTerminal) return CHAT_TERMINAL_SESSION_REASON
  if (props.drivesTerminal) return undefined
  if (props.restartsOnSend) return undefined
  if (!['active', 'ready'].includes(props.conversation.status))
    return `Chat is unavailable while the runtime is ${props.conversation.status}.`
  if (props.authority !== 'chat') return 'Chat input is owned by the active runtime.'
  if (props.awaitingApproval) return 'Waiting for approval before sending input.'
  if (!props.connected) return 'Runtime disconnected. Reconnect the transcript to continue.'
  return undefined
}
