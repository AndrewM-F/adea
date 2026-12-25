import type { RemoteConversation } from './remote-chat'
import type { ConversationRef } from './remote-navigation'

/** One conversation across every workspace. */
export function conversationKey(conversation: ConversationRef): string {
  return `${conversation.workspaceId}/${conversation.channelId}`
}

/** The drawer's two groups for a search: pinned in the order they were pinned, the rest by recency. */
export function groupConversations(
  conversations: readonly RemoteConversation[],
  pinned: readonly string[],
  query: string
): Readonly<{ pinned: RemoteConversation[]; recent: RemoteConversation[] }> {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const matches = conversations.filter((conversation) => {
    const text = `${conversation.title} ${conversation.workspaceName}`.toLowerCase()
    return words.every((word) => text.includes(word))
  })
  const byKey = new Map(matches.map((entry) => [conversationKey(entry), entry]))
  return {
    pinned: pinned.flatMap((key) => byKey.get(key) ?? []),
    recent: matches.filter((entry) => !pinned.includes(conversationKey(entry))),
  }
}

const PINNED_KEY = 'octy:pinned-conversations'

type KeyValueStore = Pick<Storage, 'getItem' | 'setItem'>

const browserStore = (): KeyValueStore | undefined => {
  try {
    return globalThis.localStorage
  } catch {
    return undefined
  }
}

/** The conversations pinned in this browser, as keys only. */
export function readPinnedConversations(
  store: KeyValueStore | undefined = browserStore()
): readonly string[] {
  try {
    const value: unknown = JSON.parse(store?.getItem(PINNED_KEY) ?? '[]')
    return Array.isArray(value) ? value.filter((entry) => typeof entry === 'string') : []
  } catch {
    return []
  }
}

export function writePinnedConversations(
  pinned: readonly string[],
  store: KeyValueStore | undefined = browserStore()
): void {
  try {
    store?.setItem(PINNED_KEY, JSON.stringify(pinned))
  } catch {
    // Private windows and full storage refuse writes; the pin then lasts for this visit.
  }
}
