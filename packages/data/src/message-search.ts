import type { OpenedMessage } from '@adea-ai/types'
import type { QueryClient } from '@tanstack/solid-query'
import { messageKeyChannel } from './query-keys'

export type OpenedMessageMatch = Readonly<{ message: OpenedMessage; snippet: string }>

function snippet(value: string, index: number, length: number) {
  const start = Math.max(0, index - 60)
  const end = Math.min(value.length, index + length + 100)
  return `${start ? '…' : ''}${value.slice(start, end)}${end < value.length ? '…' : ''}`
}

function* cachedMessages(queryClient: QueryClient, workspaceId: string) {
  for (const [key, data] of queryClient.getQueriesData<unknown>({
    queryKey: ['workspaces', workspaceId],
  })) {
    if (!data || typeof data !== 'object') continue
    // Message pages: ['workspaces', id, 'channels', channelId, 'messages', 'list', ...].
    if (messageKeyChannel(key) !== undefined && key[5] === 'list')
      yield* (data as { messages?: readonly OpenedMessage[] }).messages ?? []
    // One message: ['workspaces', id, 'messages', 'detail', messageId].
    else if (key[2] === 'messages' && key[3] === 'detail') {
      const message = (data as { message?: OpenedMessage }).message
      if (message) yield message
    }
  }
}

/**
 * Searches the message history this client has opened. Bodies are only ever readable here, on
 * the reader's own device, after the client has opened them, so the server never matches one.
 * Matches are newest first.
 */
export function searchOpenedMessages(
  queryClient: QueryClient,
  workspaceId: string,
  query: string,
  options: Readonly<{ channelId?: string; limit?: number }> = {}
): readonly OpenedMessageMatch[] {
  const term = query.trim().toLocaleLowerCase()
  if (term.length < 2) return []
  // The same message can sit in several cached pages; only its newest version counts.
  const latest = new Map<string, OpenedMessage>()
  for (const message of cachedMessages(queryClient, workspaceId)) {
    if (message.workspaceId !== workspaceId) continue
    if ((latest.get(message.id)?.version ?? -1) < message.version) latest.set(message.id, message)
  }
  const matches: OpenedMessageMatch[] = []
  for (const message of latest.values()) {
    if (message.deleted || !message.bodyText) continue
    if (options.channelId && message.channelId !== options.channelId) continue
    const index = message.bodyText.toLocaleLowerCase().indexOf(term)
    if (index >= 0)
      matches.push({ message, snippet: snippet(message.bodyText, index, term.length) })
  }
  return matches
    .toSorted(
      (left, right) =>
        right.message.createdAt.localeCompare(left.message.createdAt) ||
        left.message.id.localeCompare(right.message.id)
    )
    .slice(0, options.limit ?? 20)
}
