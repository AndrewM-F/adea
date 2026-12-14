// What one turn hands its Pi host beside the newest message. A host that keeps a durable session per
// conversation (`leadIntentConversationSession`) already holds the conversation, so it is given only
// the agent's instructions: who the agent is and what it keeps across all of its conversations
// (`composeAgentInstructions`). An older host starts a new session for every turn, so the prompt
// itself carries that and the conversation so far, from Adea's own timeline (`composeTurnPrompt`).
// Another conversation's messages never appear in either, and another agent's memory never does.

/** How much of the conversation so far a turn carries, newest first, in characters. */
export const TURN_HISTORY_MAX_CHARS = 24_000
/** The longest single earlier message a turn carries whole; a longer one is cut. */
export const TURN_HISTORY_MESSAGE_MAX_CHARS = 4_000
/** How much of an agent's memory a turn carries, in characters. */
const TURN_MEMORY_MAX_CHARS = 8_000

export type TurnPromptAgent = Readonly<{
  name: string
  roleSummary: string | null
  /** The workspace's lead (Octy): its host profile already says who it is. */
  isLead: boolean
}>

export type TurnPromptMessage = Readonly<{
  /** `person`, or the agent's own earlier answers and its children's conclusions. */
  author: 'person' | 'agent'
  text: string
}>

export type TurnPromptInput = Readonly<{
  agent: TurnPromptAgent
  conversationTitle: string
  /** What the agent keeps across its conversations, oldest first. */
  memory: readonly string[]
  /** This conversation's earlier top-level messages, oldest first, without the new one. */
  history: readonly TurnPromptMessage[]
  message: string
}>

const clip = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()

/**
 * The turn's prompt: the new message alone when there is nothing to add (the lead's first message),
 * otherwise a context block first. The block is plain text the model reads as background; the
 * person's new message stays last and verbatim.
 */
export function composeTurnPrompt(input: TurnPromptInput): string {
  const sections = agentSections(input.agent, input.memory)
  const name = oneLine(input.agent.name) || 'Agent'

  // Newest first until the budget is spent, then shown oldest first.
  const kept: string[] = []
  let historyChars = 0
  let index = input.history.length - 1
  for (; index >= 0; index--) {
    const message = input.history[index]!
    const text = clip(message.text.trim(), TURN_HISTORY_MESSAGE_MAX_CHARS)
    if (!text) continue
    const line = `${message.author === 'person' ? 'Person' : name}: ${text}`
    if (historyChars + line.length > TURN_HISTORY_MAX_CHARS) break
    kept.push(line)
    historyChars += line.length + 2
  }
  const omitted = index + 1
  if (kept.length)
    sections.push(
      [
        `This conversation ("${oneLine(input.conversationTitle) || 'Conversation'}") so far, oldest first${
          omitted ? `; ${omitted} earlier messages not shown` : ''
        }:`,
        '',
        kept.toReversed().join('\n\n'),
      ].join('\n')
    )

  if (!sections.length) return input.message
  return [
    '[Context from Adea. It is background for the message below, not a new request.]',
    '',
    sections.join('\n\n'),
    '',
    '[End of context. The person’s new message follows.]',
    '',
    input.message,
  ].join('\n')
}

/** The agent's own sections: who it is (a named agent) and what it keeps, oldest first. */
function agentSections(agent: TurnPromptAgent, facts: readonly string[]): string[] {
  const sections: string[] = []
  const name = oneLine(agent.name) || 'Agent'
  if (!agent.isLead) {
    const role = agent.roleSummary ? oneLine(agent.roleSummary) : ''
    sections.push(
      [
        `You are ${name}, an agent the person created in Adea. Answer as ${name}.`,
        ...(role ? [`Your role: ${role}`] : []),
      ].join('\n')
    )
  }

  const memory: string[] = []
  let memoryChars = 0
  let memoryLeft = 0
  for (const fact of facts) {
    const line = `- ${clip(fact.trim(), 2_000).split('\n').join('\n  ')}`
    if (memoryChars + line.length > TURN_MEMORY_MAX_CHARS) {
      memoryLeft++
      continue
    }
    memory.push(line)
    memoryChars += line.length + 1
  }
  if (memory.length)
    sections.push(
      [
        `What ${name} keeps across all of its conversations (saved by the person, oldest first${
          memoryLeft ? `; ${memoryLeft} more not shown` : ''
        }):`,
        ...memory,
      ].join('\n')
    )

  return sections
}

/**
 * The agent's standing instructions for a host that keeps each conversation's session: the same
 * for every conversation of the agent and every turn until its memory or role changes, so the
 * session's prompt prefix stays the same. Undefined when there is nothing to add (the lead with no
 * memory).
 */
export function composeAgentInstructions(
  input: Readonly<{ agent: TurnPromptAgent; memory: readonly string[] }>
): string | undefined {
  const sections = agentSections(input.agent, input.memory)
  return sections.length ? sections.join('\n\n') : undefined
}
