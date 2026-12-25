import { type AgentHqApiClient, messageStatusText } from '@adea-ai/api-client'
import type { ChannelSummary, OpenedMessage } from '@adea-ai/types'

import { conversationDisplayLabel } from '../workspace-model'

export type EarlierConversationSummary = Readonly<
  Pick<ChannelSummary, 'id' | 'kind' | 'title' | 'updatedAt' | 'lifecycleState'> & {
    latestSequence: number
  }
>

/** A message as it was, with its own ID, place and time. */
export type EarlierMessage = OpenedMessage & Readonly<{ senderName?: string; replies: number }>
/** What the machine kept. It has no attachments and leaves out the workspace, which was asked for. */
type ServedMessage = Omit<EarlierMessage, 'bodyText' | 'artifactIds' | 'workspaceId'> &
  Readonly<{ text: string | null }>
type ServedConversation = EarlierConversationSummary & Readonly<{ agentName?: string }>
export type EarlierPage = Readonly<{ messages: readonly EarlierMessage[]; more: boolean }>

export class EarlierConversationsError extends Error {
  constructor(readonly status: number) {
    super('earlier_conversations_unavailable')
    this.name = 'EarlierConversationsError'
  }
}

/** Named as the view before Roam named it: after its agent. */
function named({ agentName, ...conversation }: ServedConversation): EarlierConversationSummary {
  if (!agentName) return conversation
  const agent = new Map([['', { name: agentName }]])
  return {
    ...conversation,
    title: conversationDisplayLabel({ ...conversation, agentId: '' }, agent),
  }
}

function opened(workspaceId: string, { text, ...served }: ServedMessage): EarlierMessage {
  // A message without the list of attachments cannot be drawn.
  const message = { ...served, artifactIds: [], workspaceId }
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
        const all = await read<readonly ServedConversation[]>('/channels')
        return (
          all
            // Deleting an old conversation archived it.
            .filter((each) => each.latestSequence > 0 && each.lifecycleState === 'active')
            .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
            .map(named)
        )
      } catch (error) {
        if (error instanceof EarlierConversationsError && error.status === 404) return []
        throw error
      }
    },
    conversation: async (id: string) =>
      named(await read<ServedConversation>(`/channels/${encodeURIComponent(id)}`)),
    message: async (id: string) =>
      opened(workspaceId, await read<ServedMessage>(`/messages/${encodeURIComponent(id)}`)),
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
      return { messages: messages.map((each) => opened(workspaceId, each)), more }
    },
  }
}

export type EarlierConversations = ReturnType<typeof createEarlierConversations>
