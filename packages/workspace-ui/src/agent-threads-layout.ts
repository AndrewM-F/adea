/** Threads switches to an overlay at and below this viewport width. */
export const AGENT_THREADS_OVERLAY_QUERY = '(max-width: 48rem)'

/**
 * The conversation the Threads panel belongs to: the one Agent view shows. A new conversation
 * shows an empty chat in place of the selected one until its first message is sent, so it has no
 * threads yet, whatever conversation is still selected underneath.
 */
export function threadsConversationId(
  input: Readonly<{
    surface: 'agents' | 'conversation' | 'synced' | 'tasks'
    newConversation: boolean
    selectedChannelId: string | null
  }>
): string | null {
  return input.newConversation && input.surface === 'conversation' ? null : input.selectedChannelId
}
