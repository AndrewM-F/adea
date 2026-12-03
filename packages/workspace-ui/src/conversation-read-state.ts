import type { ChannelReadStateSummary } from '@adea-ai/types'

/** Whether a conversation reads as unread: marked so, or with unread messages or replies. */
export function channelReadsUnread(
  state: Pick<ChannelReadStateSummary, 'manuallyUnread' | 'unread'> | undefined
): boolean {
  return Boolean(state && (state.manuallyUnread || state.unread))
}
