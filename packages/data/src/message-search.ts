import { octyProactiveKindOf, type OpenedMessage } from '@adea-ai/types'
import type { QueryClient } from '@tanstack/solid-query'
import { messageKeyChannel } from './query-keys'

export type OpenedMessageMatch = Readonly<{ message: OpenedMessage; snippet: string }>

/** An index into `text` moved off the middle of a surrogate pair. */
const wholeCharacter = (text: string, index: number) =>
  (text.codePointAt(index - 1) ?? 0) > 0xffff ? index - 1 : index

/**
 * Where a position in the lower-cased text sits in `text` itself. Lower-casing keeps the length of
 * nearly every text, but not of all (İ becomes two characters).
 */
function originalIndex(text: string, lower: string, lowerIndex: number) {
  if (text.length === lower.length) return lowerIndex
  let index = 0
  let passed = 0
  for (const character of text) {
    if (passed >= lowerIndex) break
    passed += character.toLocaleLowerCase().length
    index += character.length
  }
  return index
}

function snippet(value: string, index: number, length: number) {
  const start = wholeCharacter(value, Math.max(0, index - 60))
  const end = wholeCharacter(value, Math.min(value.length, index + length + 100))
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
  options: Readonly<{
    channelId?: string
    /** Whether a conversation can still be opened; its messages can outlive it in the cache. */
    inChannel?: (channelId: string) => boolean
    limit?: number
  }> = {}
): readonly OpenedMessageMatch[] {
  const term = query.trim().normalize('NFC').toLocaleLowerCase()
  if (term.length < 2) return []
  // The same message can sit in several cached pages; only its newest version counts, and of that
  // the copy with its text: a page read before the machine's key arrived can still hold it sealed.
  const latest = new Map<string, OpenedMessage>()
  for (const message of cachedMessages(queryClient, workspaceId)) {
    if (message.workspaceId !== workspaceId) continue
    const held = latest.get(message.id)
    if (
      !held ||
      held.version < message.version ||
      (held.version === message.version && !held.bodyText && message.bodyText)
    )
      latest.set(message.id, message)
  }
  const matches: OpenedMessageMatch[] = []
  for (const message of latest.values()) {
    if (message.deleted || !message.bodyText) continue
    // A suggested task waits in the Tasks list: its text is data, and no transcript row shows it.
    if (
      message.sender.kind === 'system' &&
      octyProactiveKindOf(message.sender.systemId) === 'suggestion'
    )
      continue
    if (options.channelId && message.channelId !== options.channelId) continue
    if (options.inChannel && !options.inChannel(message.channelId)) continue
    // An accent can be stored as one code point or two (macOS filenames); both spell one letter.
    const text = message.bodyText.normalize('NFC')
    const lower = text.toLocaleLowerCase()
    const index = lower.indexOf(term)
    if (index >= 0)
      matches.push({
        message,
        snippet: snippet(text, originalIndex(text, lower, index), term.length),
      })
  }
  return matches
    .toSorted(
      (left, right) =>
        right.message.createdAt.localeCompare(left.message.createdAt) ||
        left.message.id.localeCompare(right.message.id)
    )
    .slice(0, options.limit ?? 20)
}
