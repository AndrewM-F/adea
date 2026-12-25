import { type AgentHqApiClient, messageStatusText } from '@adea-ai/api-client'
import type { ChannelSummary, OpenedMessage } from '@adea-ai/types'

export type EarlierConversationSummary = Readonly<
  Pick<ChannelSummary, 'id' | 'kind' | 'title' | 'updatedAt' | 'lifecycleState'> & {
    latestSequence: number
  }
>

/** A message as it was, with its own ID, place and time. */
export type EarlierMessage = OpenedMessage & Readonly<{ senderName?: string; replies: number }>
type ServedMessage = Omit<EarlierMessage, 'bodyText' | 'artifactIds'> &
  Readonly<{ text: string | null }>
export type EarlierPage = Readonly<{ messages: readonly EarlierMessage[]; more: boolean }>

export class EarlierConversationsError extends Error {
  constructor(readonly status: number) {
    super('earlier_conversations_unavailable')
    this.name = 'EarlierConversationsError'
  }
}

function opened({ text, ...served }: ServedMessage): EarlierMessage {
  // The archive names no attachments; a message without the list cannot be drawn.
  const message = { ...served, artifactIds: [] }
  if (text !== null) return { ...message, bodyText: text }
  if (message.bodyStatus) return { ...message, bodyText: messageStatusText(message.bodyStatus) }
  // Sealed for another device: the row says so instead of showing an empty message.
  return message.deleted ? message : { ...message, bodyContentRefId: message.id }
}

/**
 * This machine's conversations from before Roam, read and never written. They keep their own
 * addresses, so nothing here can be mistaken for a Roam conversation or sent to one.
 */
export function createEarlierConversations(
  client: Pick<AgentHqApiClient, 'readLegacyArchive'>,
  workspaceId: string
) {
  const base = `/v1/workspaces/${encodeURIComponent(workspaceId)}`
  const read = async <T>(path: string): Promise<T> => {
    const response = await client.readLegacyArchive(workspaceId, base + path)
    if (!response.ok) throw new EarlierConversationsError(response.status)
    return ((await response.json()) as { value: T }).value
  }
  return {
    /** Newest first. Empty on a machine that never had any. */
    async list(): Promise<readonly EarlierConversationSummary[]> {
      try {
        const all = await read<readonly EarlierConversationSummary[]>('/channels')
        return (
          all
            // Deleting an old conversation archived it.
            .filter((each) => each.latestSequence > 0 && each.lifecycleState === 'active')
            .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        )
      } catch (error) {
        if (error instanceof EarlierConversationsError && error.status === 404) return []
        throw error
      }
    },
    conversation: (id: string) =>
      read<EarlierConversationSummary>(`/channels/${encodeURIComponent(id)}`),
    message: async (id: string) =>
      opened(await read<ServedMessage>(`/messages/${encodeURIComponent(id)}`)),
    async messages(
      id: string,
      page: Readonly<{ before?: number; after?: number; thread?: string }> = {}
    ): Promise<EarlierPage> {
      const query = new URLSearchParams({ limit: page.thread ? '100' : '50' })
      if (page.before !== undefined) query.set('beforeSequence', String(page.before))
      else if (page.after !== undefined) query.set('afterSequence', String(page.after))
      else if (!page.thread) query.set('tail', 'true')
      if (page.thread) query.set('threadRootMessageId', page.thread)
      const { messages, more } = await read<{ messages: readonly ServedMessage[]; more: boolean }>(
        `/channels/${encodeURIComponent(id)}/messages?${query}`
      )
      return { messages: messages.map(opened), more }
    },
  }
}

export type EarlierConversations = ReturnType<typeof createEarlierConversations>
