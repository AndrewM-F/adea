/**
 * The `lead-context/v1` a group turn carries to the machine that runs it (adea-ai/adea#388).
 *
 * Message bodies are sealed end to end, so Adea cannot compose this: the addresser's own session
 * does, from the group history it already opened. That history is what Adea's read gates let the
 * addresser read (their join point and any shared earlier history), and only the part everyone in
 * the group reads goes in: the answer is posted to all of them.
 * This module is pure: it takes the opened messages and
 * the roster, and returns the JSON the session seals under the content field `lead-context`.
 *
 * Only this group's messages go in: never a direct chat, another channel, or an Agent's memory.
 */

/** Who wrote a message in the group. */
export type GroupContextSender =
  | Readonly<{ kind: 'user'; userId: string }>
  | Readonly<{ kind: 'agent'; agentId: string }>
  | Readonly<{ kind: 'system' }>

/** One message of the group as the addresser's session opened it. */
export type GroupContextMessage = Readonly<{
  id: string
  channelId: string
  sequence: number
  sender: GroupContextSender
  /** The opened text; undefined when it could not be opened here, and then it is left out. */
  text: string | undefined
  deleted?: boolean
  /** Thread replies are not part of the main conversation the Agent answers in. */
  threadRootMessageId?: string
  /** The message an Agent's answer replies to. */
  replyToMessageId?: string
}>

/** One person or Agent in the group, by the name the addresser sees. */
export type GroupContextParticipant =
  | Readonly<{ kind: 'user'; userId: string; displayName: string }>
  | Readonly<{ kind: 'agent'; agentId: string; displayName: string }>

export type GroupLeadContextInput = Readonly<{
  channelId: string
  /** The group's title, if it has one. */
  title?: string
  /** The message that asked the Agent; it is the prompt, so it is not repeated here. */
  triggerMessageId: string
  /** The Agent that was asked, and the only one that answers. */
  agentId: string
  /** The person who asked. */
  addresserUserId: string
  /** The group's current people and Agents. */
  participants: readonly GroupContextParticipant[]
  /** What the addresser's session opened of the group, in any order. */
  messages: readonly GroupContextMessage[]
  /** The first sequence every person in the group reads; earlier messages are left out. */
  readableFrom?: number
  limits?: Readonly<{ maxMessages?: number; maxBytes?: number }>
}>

export type GroupLeadContext = Readonly<{
  schemaVersion: 'lead-context/v1'
  instructions: string
  context: string
}>

export const GROUP_CONTEXT_MAX_MESSAGES = 40
export const GROUP_CONTEXT_MAX_BYTES = 32 * 1024

const encoder = new TextEncoder()
const bytes = (value: string) => encoder.encode(value).length

const CUT_MARKER = ' […]'

/** Cuts `value` to at most `budget` UTF-8 bytes, on a character boundary, marking the cut. */
function cut(value: string, budget: number): string {
  let kept = ''
  let used = bytes(CUT_MARKER)
  for (const character of value) {
    const size = bytes(character)
    if (used + size > budget) break
    kept += character
    used += size
  }
  return `${kept}${CUT_MARKER}`
}

/** A name on one line, so it cannot pass for another speaker's line. */
const oneLine = (value: string) => value.replace(/\s+/g, ' ').trim()

function nameOf(
  sender: GroupContextSender,
  participants: readonly GroupContextParticipant[]
): string {
  if (sender.kind === 'system') return 'ADEA'
  const found = participants.find((participant) =>
    sender.kind === 'user'
      ? participant.kind === 'user' && participant.userId === sender.userId
      : participant.kind === 'agent' && participant.agentId === sender.agentId
  )
  const name = found ? oneLine(found.displayName) : ''
  if (name) return name
  return sender.kind === 'user' ? 'A former member' : 'A former agent'
}

/**
 * The group context for one addressed turn, or null when the trigger is not among the messages.
 *
 * The context holds the group's messages since the addresser's last question this Agent answered,
 * before the trigger and from `readableFrom` on,
 * each labelled with its author's name: at most `maxMessages` (40) and
 * `maxBytes` (32 KB) of the newest, oldest first. Messages from another channel, thread replies,
 * deleted messages and ones that could not be opened are left out.
 */
export function composeGroupLeadContext(input: GroupLeadContextInput): GroupLeadContext | null {
  const maxMessages = Math.max(0, input.limits?.maxMessages ?? GROUP_CONTEXT_MAX_MESSAGES)
  const maxBytes = Math.max(0, input.limits?.maxBytes ?? GROUP_CONTEXT_MAX_BYTES)
  const main = input.messages
    .filter((message) => message.channelId === input.channelId && !message.threadRootMessageId)
    .toSorted((left, right) => left.sequence - right.sequence)
  const trigger = main.find((message) => message.id === input.triggerMessageId)
  if (!trigger) return null
  const before = main.filter((message) => message.sequence < trigger.sequence)
  // The Agent keeps one session per person who asks in a group. It holds this person's questions and
  // its answers to them, so the context starts after the last one, without the answer itself.
  const answers = new Map(
    before.flatMap((message) =>
      message.sender.kind === 'agent' &&
      message.sender.agentId === input.agentId &&
      message.replyToMessageId
        ? [[message.replyToMessageId, message.id] as const]
        : []
    )
  )
  const previous = before.findLast(
    (message) =>
      message.sender.kind === 'user' &&
      message.sender.userId === input.addresserUserId &&
      answers.has(message.id)
  )
  const since = before.filter(
    (message) =>
      message.sequence >= (input.readableFrom ?? 0) &&
      (!previous ||
        (message.sequence > previous.sequence && message.id !== answers.get(previous.id))) &&
      !message.deleted &&
      typeof message.text === 'string' &&
      message.text.trim().length > 0
  )
  const lines: string[] = []
  let used = 0
  for (const message of since.toReversed()) {
    if (lines.length >= maxMessages) break
    const line = `${nameOf(message.sender, input.participants)}: ${message.text!.trim()}`
    // Lines are joined by one newline byte each.
    const separator = lines.length ? 1 : 0
    const remaining = maxBytes - used - separator
    if (bytes(line) <= remaining) {
      lines.push(line)
      used += bytes(line) + separator
      continue
    }
    // The oldest line that still fits in part closes the window, cut and marked.
    if (remaining > bytes(CUT_MARKER)) lines.push(cut(line, remaining))
    break
  }
  const agentName = nameOf({ kind: 'agent', agentId: input.agentId }, input.participants)
  const addresserName = nameOf({ kind: 'user', userId: input.addresserUserId }, input.participants)
  const people = input.participants
    .filter((participant) => participant.kind === 'user')
    .map((participant) => oneLine(participant.displayName))
    .filter(Boolean)
  const agents = input.participants
    .filter((participant) => participant.kind === 'agent')
    .map((participant) => oneLine(participant.displayName))
    .filter(Boolean)
  const title = input.title ? oneLine(input.title) : ''
  const instructions = [
    `You are ${agentName}, in a group conversation${title ? ` called "${title}"` : ''}.`,
    `People in the group: ${people.length ? people.join(', ') : 'none listed'}.`,
    `Agents in the group: ${agents.length ? agents.join(', ') : agentName}.`,
    `${addresserName} asked you this turn, so only you answer it. Another agent answers only when someone asks it.`,
    previous
      ? `The context holds the group’s messages since you last answered ${addresserName} here, oldest first.`
      : 'The context holds the group’s recent messages, oldest first.',
    `It holds only what everyone in this group can read. Each line starts with its author’s name.`,
  ].join('\n')
  return {
    schemaVersion: 'lead-context/v1',
    instructions,
    context: lines.toReversed().join('\n'),
  }
}

/** The JSON a session seals under `lead-context`, or undefined when there is no context. */
export function groupLeadContextJson(input: GroupLeadContextInput): string | undefined {
  const composed = composeGroupLeadContext(input)
  return composed ? JSON.stringify(composed) : undefined
}
