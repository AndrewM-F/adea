// An Agent's memory in a workspace Adea serves (adea#440), on this session's end of the relay: the
// facts a turn proposed are opened here and filed for the person's review, and the facts the person
// saved or approved go with their own direct chats' turns, sealed for the machine like the prompt.
import type { AgentHqApiClient } from '@adea-ai/api-client'
import type {
  RelayLeadContextSource,
  RelayMemoryProposalsSeal,
} from '@adea-ai/api-client/relay-lead-turn'

import { askedAgent } from './group-lead-context-source'

/** How much of an Agent's memory a turn carries, in characters (as on a desktop). */
const TURN_MEMORY_MAX_CHARS = 8_000
const FACT_MAX_CHARS = 2_000

export type AgentMemoryRelayClient = Pick<
  AgentHqApiClient,
  | 'getMessage'
  | 'getChannel'
  | 'listAddressedTurns'
  | 'listAgentMemory'
  | 'listAgents'
  | 'proposeAgentMemory'
>

type Channel = Awaited<ReturnType<AgentHqApiClient['getChannel']>>['channel']

/** The Agent a turn in this conversation asked: a direct chat's own, or a group's only Agent. */
export function turnAgentOf(channel: Channel): string | undefined {
  if (channel.kind !== 'group') return channel.agentId ?? undefined
  const agents = channel.participants.flatMap((participant) =>
    participant.kind === 'agent' ? [participant.agentId] : []
  )
  return agents.length === 1 ? agents[0] : (channel.agentId ?? undefined)
}

/** Who an Agent the person created is, as this computer's own chats say it. */
export function agentIdentityInstructions(name: string): string {
  const own = name.replace(/\s+/g, ' ').trim()
  return own ? `You are ${own}, an agent the person created in ADEA. Answer as ${own}.` : ''
}

/** Leads met in this session: Octy's own profile says who it is, so its chats read nothing more. */
const knownLeads = new Set<string>()

/** The identity an Agent's direct chat carries; empty for the lead, and when it cannot be read. */
async function identityOf(
  client: Pick<AgentHqApiClient, 'listAgents'>,
  workspaceId: string,
  agentId: string
): Promise<string> {
  if (knownLeads.has(agentId)) return ''
  try {
    const agent = (await client.listAgents(workspaceId)).find(({ id }) => id === agentId)
    if (!agent) return ''
    if (!agent.isWorkspaceLead) return agentIdentityInstructions(agent.name)
    knownLeads.add(agentId)
  } catch {
    // The turn runs without it.
  }
  return ''
}

/** The instructions that carry what the Agent keeps about this person, oldest first. */
export function agentMemoryInstructions(facts: readonly string[]): string | undefined {
  const lines: string[] = []
  let used = 0
  let left = 0
  for (const fact of facts) {
    const trimmed = fact.trim()
    if (!trimmed) continue
    const clipped =
      trimmed.length > FACT_MAX_CHARS ? `${trimmed.slice(0, FACT_MAX_CHARS - 1)}…` : trimmed
    const line = `- ${clipped.split('\n').join('\n  ')}`
    if (used + line.length > TURN_MEMORY_MAX_CHARS) {
      left += 1
      continue
    }
    lines.push(line)
    used += line.length + 1
  }
  if (!lines.length) return undefined
  return [
    `What you keep about this person across their chats with you (saved or approved by them, oldest first${
      left ? `; ${left} more not shown` : ''
    }):`,
    ...lines,
  ].join('\n')
}

/**
 * The turn's `lead-context`: a group's (from `inner`), or for a person's own direct chat with an
 * Agent, what that Agent keeps about them. A group never gets one person's memory: everyone in it
 * reads the answer. A read that fails leaves the memory out; a turn never waits on it.
 */
export function withAgentMemoryContext(input: {
  client: AgentMemoryRelayClient
  workspaceId: string
  inner?: RelayLeadContextSource
}): RelayLeadContextSource {
  return async (turn) => {
    const group = input.inner ? await input.inner(turn).catch(() => undefined) : undefined
    if (group !== undefined) return group
    try {
      const { message } = await input.client.getMessage(input.workspaceId, turn.messageId)
      if (message.sender.kind !== 'user') return undefined
      const { channel } = await input.client.getChannel(input.workspaceId, message.channelId)
      if (channel.kind === 'group' || !channel.agentId) return undefined
      const { agentId } = channel
      const [identity, kept] = await Promise.all([
        identityOf(input.client, input.workspaceId, agentId),
        input.client
          .listAgentMemory(input.workspaceId, agentId)
          .then(({ memory }) =>
            agentMemoryInstructions(
              memory.filter((entry) => !entry.unreadable).map((entry) => entry.text)
            )
          )
          .catch(() => undefined),
      ])
      const instructions = [identity, kept].filter(Boolean).join('\n\n')
      return instructions
        ? JSON.stringify({ schemaVersion: 'lead-context/v1', instructions })
        : undefined
    } catch {
      return undefined
    }
  }
}

/** Turns whose proposals this session filed already; a later read of the same turn files none. */
const filedTurns = new Set<string>()
const FILED_TURNS_MAX = 500

/**
 * Opens the memory a completed turn proposed and files it for the person's review. Adea files each
 * proposal once, so a turn read again by another of their sessions adds nothing.
 */
export async function fileAgentMemoryProposals(input: {
  client: AgentMemoryRelayClient
  workspaceId: string
  content: Readonly<{
    openField(messageId: string, field: string, seal: RelayMemoryProposalsSeal): Promise<string>
  }>
  intentId: string
  messageId: string
  /** The message that asked, when the turn ran under an id of its own. */
  triggerMessageId?: string
  seal: RelayMemoryProposalsSeal
}): Promise<number> {
  const turnKey = `${input.workspaceId}:${input.intentId}`
  if (filedTurns.has(turnKey)) return 0
  const [{ memoryProposalsOf }, plaintext] = await Promise.all([
    import('@adea-ai/api-client/relay-lead-turn'),
    input.content.openField(input.messageId, 'memory-proposals', input.seal),
  ])
  const proposals = memoryProposalsOf(plaintext).slice(0, 5)
  if (!proposals.length) return 0
  const { message } = await input.client.getMessage(
    input.workspaceId,
    input.triggerMessageId ?? input.messageId
  )
  const { channel } = await input.client.getChannel(input.workspaceId, message.channelId)
  // A group's other Agent ran this one; the lead's own turn is the group's lead's.
  const agentId = input.triggerMessageId
    ? await askedAgent(input.client, input.workspaceId, channel, input.intentId)
    : turnAgentOf(channel)
  if (!agentId) return 0
  const filed = await input.client.proposeAgentMemory(
    input.workspaceId,
    agentId,
    input.intentId,
    proposals
  )
  filedTurns.add(turnKey)
  if (filedTurns.size > FILED_TURNS_MAX) filedTurns.delete(filedTurns.values().next().value!)
  return filed
}
