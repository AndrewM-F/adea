import type { ChannelReadStateSummary } from '@adea-ai/types'

/**
 * Whether a refreshed read-state record shows the same values the sidebar reads.
 *
 * The sidebar orders conversations by `latestActivityAt` and derives unread marks
 * and the Mark all read button from the unread counts and `manuallyUnread`. A
 * refetch returns fresh objects even when none of those changed; keeping the
 * previous record lets the activity parser and the property projections reuse
 * their caches, and returning the previous list keeps every row's bindings and
 * keyed projection untouched.
 */
function sameSidebarReadState(
  previous: ChannelReadStateSummary,
  next: ChannelReadStateSummary
): boolean {
  if (previous === next) return true
  return (
    previous.channelId === next.channelId &&
    previous.latestActivityAt === next.latestActivityAt &&
    (previous.topLevelUnreadCount ?? 0) === (next.topLevelUnreadCount ?? 0) &&
    (previous.threadUnreadCount ?? 0) === (next.threadUnreadCount ?? 0) &&
    Boolean(previous.manuallyUnread) === Boolean(next.manuallyUnread)
  )
}

/**
 * Keeps the previous read-state array when a refetch changed nothing the sidebar
 * shows, and keeps unchanged record identities inside a changed one. Runs in one
 * pass and allocates only after the first changed record.
 */
export function reconcileSidebarReadState(
  previous: readonly ChannelReadStateSummary[] | undefined,
  next: readonly ChannelReadStateSummary[]
): readonly ChannelReadStateSummary[] {
  if (!previous || previous === next) return next
  const count = next.length
  if (previous.length === count) {
    let firstChanged = -1
    for (let index = 0; index < count; index += 1) {
      if (!sameSidebarReadState(previous[index]!, next[index]!)) {
        firstChanged = index
        break
      }
    }
    if (firstChanged < 0) return previous
    // Same channel at the same position: only its values changed, so the fast
    // positional path can keep every other record's identity.
    if (previous[firstChanged]!.channelId === next[firstChanged]!.channelId) {
      const result = previous.slice(0, firstChanged)
      for (let index = firstChanged; index < count; index += 1) {
        const before = previous[index]!
        const current = next[index]!
        result.push(sameSidebarReadState(before, current) ? before : current)
      }
      return result
    }
  }
  // A record was added or removed, or the server reordered the list: match by
  // channel so the unchanged records still keep their identities.
  const byChannel = new Map<string, ChannelReadStateSummary>()
  for (let index = 0; index < previous.length; index += 1) {
    const state = previous[index]!
    byChannel.set(state.channelId, state)
  }
  const result: ChannelReadStateSummary[] = []
  for (let index = 0; index < count; index += 1) {
    const current = next[index]!
    const before = byChannel.get(current.channelId)
    result.push(before && sameSidebarReadState(before, current) ? before : current)
  }
  if (
    result.length === previous.length &&
    result.every((state, index) => state === previous[index])
  )
    return previous
  return result
}
