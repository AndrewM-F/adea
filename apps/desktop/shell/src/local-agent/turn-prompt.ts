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
/** How much of the skills turned on for an agent a turn carries, in characters. */
const TURN_SKILLS_MAX_CHARS = 3_000
/**
 * How long the agent's own sections may be together: under the 12,000 characters a Pi host takes as
 * a conversation's instructions, with room for a group's context. Memory gives way first.
 */
const TURN_AGENT_SECTIONS_MAX_CHARS = 10_500

export type TurnPromptAgent = Readonly<{
  name: string
  roleSummary: string | null
  /** The workspace's lead (Octy): its host profile already says who it is. */
  isLead: boolean
  /** The person's own instructions for this agent, from its profile settings. */
  instructions?: string | null
  /** The skills turned on for this agent whose content is still the content turned on. */
  skills?: readonly TurnPromptSkill[]
}>

/** A skill turned on for the agent: what it is for, and its instructions. */
type TurnPromptSkill = Readonly<{ name: string; description?: string; body: string }>

export type TurnPromptMessage = Readonly<{
  /** `person`, or the agent's own earlier answers and its children's conclusions. */
  author: 'person' | 'agent'
  /** In a group, who said it by display name, since several agents answer there. */
  authorName?: string
  text: string
}>

/** A group conversation the turn is taken in: several agents, and only the addressed ones answer. */
export type TurnPromptGroup = Readonly<{
  title: string
  /** The group's agents by name, the turn's own agent included. */
  agents: readonly string[]
  /** The agents the person's message is for, by name. */
  addressed: readonly string[]
}>

export type TurnPromptInput = Readonly<{
  agent: TurnPromptAgent
  /** Set when the turn is one agent's in a group. */
  group?: TurnPromptGroup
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
  if (input.group) sections.push(groupSection(input.agent, input.group))
  const transcript = historySection(
    input.agent,
    input.history,
    `This ${input.group ? 'group conversation' : 'conversation'} ("${
      oneLine(input.conversationTitle) || 'Conversation'
    }") so far, oldest first`
  )
  if (transcript) sections.push(transcript)

  if (!sections.length) return input.message
  return withContext(sections, input.message)
}

/**
 * The messages of a conversation whose agent goes on in a new session, told once before the person's
 * next message. The agent's own sections go apart, so only what was said is here.
 */
export function composeEarlierMessages(
  input: Readonly<{
    agent: TurnPromptAgent
    history: readonly TurnPromptMessage[]
    message: string
  }>
): string {
  const said = historySection(
    input.agent,
    input.history,
    'This conversation so far, oldest first. You answer as ' +
      `${oneLine(input.agent.name) || 'Agent'}`
  )
  return said ? withContext([said], input.message) : input.message
}

const withContext = (sections: readonly string[], message: string) =>
  [
    '[Context from ADEA. It is background for the message below, not a new request.]',
    '',
    sections.join('\n\n'),
    '',
    '[End of context. The person’s new message follows.]',
    '',
    message,
  ].join('\n')

/** Earlier messages, newest first until the budget is spent, then shown oldest first. */
function historySection(
  agent: TurnPromptAgent,
  history: readonly TurnPromptMessage[],
  heading: string
): string | undefined {
  const name = oneLine(agent.name) || 'Agent'
  const kept: string[] = []
  let historyChars = 0
  let index = history.length - 1
  for (; index >= 0; index--) {
    const message = history[index]!
    const text = clip(message.text.trim(), TURN_HISTORY_MESSAGE_MAX_CHARS)
    if (!text) continue
    const author =
      (message.authorName && oneLine(message.authorName)) ||
      (message.author === 'person' ? 'Person' : name)
    const line = `${author}: ${text}`
    if (historyChars + line.length > TURN_HISTORY_MAX_CHARS) break
    kept.push(line)
    historyChars += line.length + 2
  }
  const omitted = index + 1
  if (!kept.length) return undefined
  return [
    `${heading}${omitted ? `; ${omitted} earlier messages not shown` : ''}:`,
    '',
    kept.toReversed().join('\n\n'),
  ].join('\n')
}

/** Where a group turn is taken: who is there, and that only the addressed agent answers, as itself. */
function groupSection(agent: TurnPromptAgent, group: TurnPromptGroup): string {
  const name = oneLine(agent.name) || 'Agent'
  const names = (list: readonly string[]) => list.map((entry) => oneLine(entry)).join(', ')
  return [
    `You are ${name}, one of the agents in the group conversation "${
      oneLine(group.title) || 'Group'
    }". In it: Person (the owner of this workspace), ${names(group.agents)}.`,
    `The person's new message is addressed to: ${names(group.addressed)}. Answer only as ${name}, ` +
      'for yourself. Do not answer for the other agents or speak in their name; they answer on ' +
      'their own. Each earlier message is labelled with who said it.',
  ].join('\n')
}

/**
 * A group turn's context for a host that keeps each conversation's session: where the agent is, and
 * what was said in the group since its last turn there (its session already holds what came before,
 * and its own answers). Composed for every turn, since the group moves on between them.
 */
export function composeGroupContext(
  input: Readonly<{
    agent: TurnPromptAgent
    group: TurnPromptGroup
    /** The group's messages since the agent's last turn in it, oldest first, without the new one. */
    since: readonly TurnPromptMessage[]
    /** Whether the agent took an earlier turn in this group. */
    returning: boolean
  }>
): string {
  const transcript = historySection(
    input.agent,
    input.since,
    input.returning
      ? 'What was said in the group since your last turn in it, oldest first'
      : `The group conversation ("${oneLine(input.group.title) || 'Group'}") so far, oldest first`
  )
  return [groupSection(input.agent, input.group), ...(transcript ? [transcript] : [])].join('\n\n')
}

/**
 * The agent's own sections: who it is (a named agent), the person's instructions for it, the skills
 * turned on for it, and what it keeps, oldest first.
 */
function agentSections(agent: TurnPromptAgent, facts: readonly string[]): string[] {
  const sections: string[] = []
  const name = oneLine(agent.name) || 'Agent'
  if (!agent.isLead) {
    const role = agent.roleSummary ? oneLine(agent.roleSummary) : ''
    sections.push(
      [
        `You are ${name}, an agent the person created in ADEA. Answer as ${name}.`,
        ...(role ? [`Your role: ${role}`] : []),
      ].join('\n')
    )
  }
  const instructions = agent.instructions?.trim()
  if (instructions)
    sections.push(
      [`The person's standing instructions for ${name}:`, clip(instructions, 2_000)].join('\n')
    )
  const skills = skillsSection(name, agent.skills ?? [])
  if (skills) sections.push(skills)

  const used = sections.reduce((total, section) => total + section.length + 2, 0)
  const budget = Math.max(
    1_000,
    Math.min(TURN_MEMORY_MAX_CHARS, TURN_AGENT_SECTIONS_MAX_CHARS - used)
  )
  const memory: string[] = []
  let memoryChars = 0
  let memoryLeft = 0
  for (const fact of facts) {
    const line = `- ${clip(fact.trim(), 2_000).split('\n').join('\n  ')}`
    if (memoryChars + line.length > budget) {
      memoryLeft++
      continue
    }
    memory.push(line)
    memoryChars += line.length + 1
  }
  if (memory.length)
    sections.push(
      [
        `What ${name} keeps across all of its conversations (saved or approved by the person, oldest first, each with where it came from${
          memoryLeft ? `; ${memoryLeft} more not shown` : ''
        }):`,
        ...memory,
      ].join('\n')
    )

  return sections
}

/** The skills turned on for the agent, each cut to an even share of the skills budget. */
function skillsSection(name: string, skills: readonly TurnPromptSkill[]): string | undefined {
  if (!skills.length) return undefined
  const heading = `Skills turned on for ${name}. Follow one when the request matches what it is for:`
  const share = Math.floor((TURN_SKILLS_MAX_CHARS - heading.length) / skills.length) - 2
  if (share < 80) return undefined
  const entries = skills.map((skill) => {
    const title = `## ${oneLine(skill.name)}${skill.description ? ` (${oneLine(skill.description)})` : ''}`
    return clip([title, skill.body.trim()].filter(Boolean).join('\n'), share)
  })
  return [heading, ...entries].join('\n\n')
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
