import type { AgentHqApiClient } from '@adea-ai/api-client'
import type {
  GroupContextMessage,
  GroupContextParticipant,
  GroupContextSender,
} from '@adea-ai/api-client/group-lead-context'
import type { RelayLeadContextSource } from '@adea-ai/api-client/relay-lead-turn'
import type { MessageSenderRef, OpenedMessage } from '@adea-ai/types'

/** What composing a group turn's context reads, as the signed-in addresser. */
export type GroupLeadContextClient = Pick<
  AgentHqApiClient,
  | 'getMessage'
  | 'getChannel'
  | 'getGroupStanding'
  | 'listMessages'
  | 'listAddressedTurns'
  | 'listWorkspaceMembers'
  | 'listAgents'
>

/** The newest page of the group before and with the trigger; the context keeps at most 40. */
const HISTORY_PAGE = 100
/** Pages of the group's addressed turns read to find the Agent this intent asked. */
const TURN_PAGES = 5
const TURN_PAGE_LIMIT = 200

const senderOf = (sender: MessageSenderRef): GroupContextSender =>
  sender.kind === 'user'
    ? { kind: 'user', userId: sender.userId }
    : sender.kind === 'agent'
      ? { kind: 'agent', agentId: sender.agentId }
      : { kind: 'system' }

const contextMessage = (message: OpenedMessage): GroupContextMessage => ({
  id: message.id,
  channelId: message.channelId,
  sequence: message.sequence,
  sender: senderOf(message.sender),
  text: message.bodyText,
  deleted: message.deleted,
  ...(message.threadRootMessageId ? { threadRootMessageId: message.threadRootMessageId } : {}),
  ...(message.replyToMessageId ? { replyToMessageId: message.replyToMessageId } : {}),
})

/**
 * The first sequence that every person now in the group reads without an explicit share, and that the
 * asked Agent was there for. An Agent's answer is posted to all of them, and an Agent added later is a
 * new member like any other, so it is told nothing earlier: when a direct chat becomes a group, what
 * was said before the others joined stays out.
 */
export async function groupReadableFrom(
  client: Pick<AgentHqApiClient, 'getGroupStanding'>,
  workspaceId: string,
  channelId: string,
  agentId: string
): Promise<number> {
  const { standing } = await client.getGroupStanding(workspaceId, channelId)
  return Math.max(
    0,
    ...standing.members.flatMap((member) =>
      (member.participant.kind === 'user' ? member.inForce : member.participant.agentId === agentId)
        ? [member.joinedSequence]
        : []
    )
  )
}

/** The Agent the intent asked: its addressed turn, else the group's only or lead Agent. */
export async function askedAgent(
  client: Pick<AgentHqApiClient, 'listAddressedTurns'>,
  workspaceId: string,
  channel: Readonly<{ id: string; agentId?: string; participants: readonly { kind: string }[] }>,
  intentId: string
): Promise<string | undefined> {
  let after: string | undefined
  for (let page = 0; page < TURN_PAGES; page += 1) {
    const read = await client
      .listAddressedTurns(workspaceId, channel.id, {
        ...(after ? { after } : {}),
        limit: TURN_PAGE_LIMIT,
      })
      .catch(() => null)
    if (!read) break
    const turn = read.turns.find((candidate) => candidate.leadTurnIntentId === intentId)
    if (turn) return turn.agentId
    if (!read.nextAfter) break
    after = read.nextAfter
  }
  const agents = channel.participants.filter(
    (participant): participant is { kind: 'agent'; agentId: string } => participant.kind === 'agent'
  )
  if (agents.length === 1) return agents[0]!.agentId
  return channel.agentId
}

/**
 * The `lead-context` source for this session's lead turns: for a turn asked in a group, the group's
 * recent messages as this person's session opened them (Adea serves only what they may read) and
 * who is in the group, by the names they see. Any other conversation, or a read that fails, leaves
 * the context out: a turn never waits on it.
 */
export function groupLeadContextSource(input: {
  client: GroupLeadContextClient
  workspaceId: string
}): RelayLeadContextSource {
  const { client, workspaceId } = input
  return async ({ intentId, messageId }) => {
    const { message: trigger } = await client.getMessage(workspaceId, messageId)
    if (trigger.sender.kind !== 'user' || trigger.threadRootMessageId) return undefined
    const { channel } = await client.getChannel(workspaceId, trigger.channelId)
    if (channel.kind !== 'group') return undefined
    const agentId = await askedAgent(client, workspaceId, channel, intentId)
    if (!agentId) return undefined
    const [page, readableFrom, members, agents, { groupLeadContextJson }] = await Promise.all([
      client.listMessages(workspaceId, channel.id, {
        beforeSequence: trigger.sequence + 1,
        limit: HISTORY_PAGE,
      }),
      groupReadableFrom(client, workspaceId, channel.id, agentId),
      client
        .listWorkspaceMembers(workspaceId)
        .then((listed) => listed.members)
        .catch(() => []),
      client.listAgents(workspaceId).catch(() => []),
      import('@adea-ai/api-client/group-lead-context'),
    ])
    const participants: GroupContextParticipant[] = channel.participants.map((participant) => {
      if (participant.kind === 'user') {
        const member = members.find((candidate) => candidate.userId === participant.userId)
        return {
          kind: 'user',
          userId: participant.userId,
          displayName: member?.displayName?.trim() || 'A member',
        }
      }
      const agent = agents.find((candidate) => candidate.id === participant.agentId)
      return {
        kind: 'agent',
        agentId: participant.agentId,
        displayName: agent?.name.trim() || 'An agent',
      }
    })
    // The trigger is read again from the page so it carries the page's view of the channel.
    const messages = page.messages.some((message) => message.id === trigger.id)
      ? page.messages
      : [...page.messages, trigger]
    return groupLeadContextJson({
      channelId: channel.id,
      ...(channel.title && !channel.unopened ? { title: channel.title } : {}),
      triggerMessageId: trigger.id,
      agentId,
      addresserUserId: trigger.sender.userId,
      participants,
      messages: messages.map(contextMessage),
      readableFrom,
    })
  }
}
