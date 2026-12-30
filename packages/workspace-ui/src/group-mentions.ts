import type { AgentSummary, ChannelSummary, ConversationParticipantRef } from '@adea-ai/types'

import { parseAgentMentions } from './workspace-text-match'

/**
 * @mentions in a group (#388): the composer's @ list offers the group's own Agents, and a picked or
 * typed mention addresses that Agent by identity, never by a name the server would have to guess.
 */

const groupAgentIds = (channel: ChannelSummary | undefined) =>
  new Set(
    (channel?.participants ?? []).flatMap((participant) =>
      participant.kind === 'agent' ? [participant.agentId] : []
    )
  )

/** The Agents a group's @ list offers: those in the group, in the workspace's order. */
export function groupMentionAgents(
  channel: ChannelSummary | undefined,
  agents: readonly AgentSummary[]
): readonly AgentSummary[] {
  const members = groupAgentIds(channel)
  return agents.filter((agent) => members.has(agent.id))
}

export type DraftMentions = Readonly<{
  /** The Agents the text names, each by identity. */
  agentIds: readonly string[]
  /** Names several Agents share where the person has not said which one they mean. */
  ambiguous: readonly string[]
}>

/**
 * Who a message being written names with @, among the Agents the person can ask. A name only one
 * Agent has is that Agent. One that several share asks nobody until the person picks which: `picked`
 * holds the ones chosen from the @ list or the recipient picker.
 */
export function draftMentions(
  text: string,
  agents: readonly AgentSummary[],
  picked: ReadonlySet<string>
): DraftMentions {
  const named = new Set(
    parseAgentMentions(text, agents).flatMap((mention) =>
      mention.kind === 'agent' ? [mention.agentId] : []
    )
  )
  const byName = new Map<string, AgentSummary[]>()
  for (const agent of agents) {
    if (!named.has(agent.id)) continue
    const name = agent.name.toLocaleLowerCase()
    byName.set(name, [...(byName.get(name) ?? []), agent])
  }
  const agentIds: string[] = []
  const ambiguous: string[] = []
  for (const same of byName.values()) {
    const meant = same.length === 1 ? same : same.filter(({ id }) => picked.has(id))
    if (meant.length) agentIds.push(...meant.map(({ id }) => id))
    else ambiguous.push(same[0]!.name)
  }
  return { agentIds, ambiguous }
}

/** A draft's mentions as the message that carries it names them. */
export const mentionRefs = (mentions: DraftMentions): readonly ConversationParticipantRef[] =>
  mentions.agentIds.map((agentId) => ({ kind: 'agent', agentId }))

/** The group's Agents a message mentions, in the order mentioned; anyone else is left out. */
export function groupMentions(
  channel: ChannelSummary | undefined,
  mentions: readonly ConversationParticipantRef[]
): readonly string[] {
  const members = groupAgentIds(channel)
  return [
    ...new Set(
      mentions.flatMap((mention) =>
        mention.kind === 'agent' && members.has(mention.agentId) ? [mention.agentId] : []
      )
    ),
  ]
}

/**
 * Who a group message addresses: the picker's Agents, then the group's Agents mentioned with @, by
 * identity and once each. A cloud group and a group on this machine address the same way.
 */
export function groupAddressedAgentIds(
  channel: ChannelSummary | undefined,
  recipients: readonly string[],
  mentions: readonly ConversationParticipantRef[]
): readonly string[] {
  return [...new Set([...recipients, ...groupMentions(channel, mentions)])]
}

/**
 * The fields a group message carries: no mention by name (the server never guesses an Agent from
 * one), and, when it addresses any Agent, the explicit request naming each by identity, with the
 * payer the sender picked.
 */
export function groupMessageFields<Payer extends Readonly<{ fundingSource: string }>>(
  agentIds: readonly string[],
  payer: Payer | undefined
) {
  return {
    mentions: [] as ConversationParticipantRef[],
    ...(agentIds.length
      ? {
          groupAddressRequest: {
            schemaVersion: 'group-address/v1' as const,
            agentIds: [...agentIds],
            // Retained with the request, so a retry after a reload keeps the payer.
            ...(payer ? { requestedPayer: payer } : {}),
          },
        }
      : {}),
  }
}
