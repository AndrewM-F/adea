import type { ApiModelChoice } from '@adea-ai/api-client/model-connections'
import type { AgentSummary, ProjectSummary } from '@adea-ai/types'

import type { ComposerSubmission } from './message-composer'

/** The composer's channel id until the conversation exists; it also names the draft. */
export { NEW_CONVERSATION_DRAFT } from '@adea-ai/state'

/** The prompts offered under an empty New conversation; choosing one fills the composer. */
export const NEW_CONVERSATION_SUGGESTIONS = [
  'Review my open pull requests',
  'Plan the next milestone',
  'Summarize what ran overnight',
] as const

/**
 * What Octy says first in a new conversation. Drawn on this device only, as Octy's message: it is
 * not stored and never reaches the model.
 */
export const OCTY_WELCOME_MESSAGES = [
  'Hey, how can I help you today?',
  'Hi there! What are we working on?',
  'Hello! What should we tackle first?',
  'Hey! What’s on your mind today?',
  'Good to see you. Where should we start?',
  'Hi! Point me at a task and I’ll get going.',
  'Hey, I’m ready when you are. What’s up?',
  'Hello! What can I take off your plate?',
] as const

const WELCOME_KEY = 'adea.octy-welcome'
let lastWelcome: number | undefined

/**
 * The next welcome in turn, so two new conversations in a row greet differently. The turn is kept
 * in this browser's storage (and for this page without it); the first one is picked at random.
 */
export function nextOctyWelcome(random: () => number = Math.random): string {
  const count = OCTY_WELCOME_MESSAGES.length
  let previous = lastWelcome
  try {
    const stored = Number.parseInt(globalThis.localStorage?.getItem(WELCOME_KEY) ?? '', 10)
    if (Number.isInteger(stored) && stored >= 0) previous = stored
  } catch {
    // Storage is unavailable: this page's turn stands.
  }
  const index =
    previous === undefined ? Math.floor(random() * count) % count : (previous + 1) % count
  lastWelcome = index
  try {
    globalThis.localStorage?.setItem(WELCOME_KEY, String(index))
  } catch {
    // As above.
  }
  return OCTY_WELCOME_MESSAGES[index]!
}

/** The longest title Adea opens a conversation with. */
export const CONVERSATION_TITLE_LIMIT = 120

/** The start of the character `index` falls in, so a cut there never splits an emoji or an accent. */
export function characterStart(text: string, index: number): number {
  // Read only around the cut: a first line can be a pasted page.
  const from = Math.max(0, index - 64)
  const near = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    .segment(text.slice(from, index + 64))
    .containing(index - from)
  return near ? from + near.index : index
}

/** `text` as a title of at most `limit` characters, cut on a word boundary where there is one. */
export function shortTitle(text: string, limit = CONVERSATION_TITLE_LIMIT): string {
  if (text.length <= limit) return text
  const cut = text.slice(0, characterStart(text, limit - 1))
  const space = cut.lastIndexOf(' ')
  return `${(space > limit / 2 ? cut.slice(0, space) : cut).trimEnd()}…`
}

const TITLE_LIMIT = 60

/**
 * A new conversation is named from its first message: the first line, trimmed and shortened on a word
 * boundary. It can be renamed later like any other conversation.
 */
export function newConversationTitle(bodyText: string): string {
  const line =
    bodyText
      .split('\n')
      .map((part) => part.trim())
      .find(Boolean) ?? ''
  const flat = line.replace(/\s+/g, ' ')
  if (!flat) return 'New conversation'
  return shortTitle(flat, TITLE_LIMIT)
}

/** Who a new conversation can be with: active Agents, the workspace lead first. */
export function newConversationAgents(agents: readonly AgentSummary[]): readonly AgentSummary[] {
  return agents
    .filter((agent) => agent.lifecycleState === 'active')
    .toSorted(
      (left, right) =>
        Number(right.isWorkspaceLead === true) - Number(left.isWorkspaceLead === true)
    )
}

/**
 * Who else can join a new group on this machine: its active Agents, and of those that live with a
 * provider only one whose provider can take part in a group and that is still linked.
 */
export function newConversationGroupAgents(
  agents: readonly AgentSummary[],
  currentUserId?: string
): readonly AgentSummary[] {
  return agents.filter(
    ({ external }) =>
      !external ||
      (external.groups === true &&
        external.state !== 'revoked' &&
        // Only whoever linked an outside agent can add it, as in Manage group.
        (external.ownerUserId === undefined || external.ownerUserId === currentUserId))
  )
}

/** A new group's opening message, addressing every Agent in the group as @mentions do. */
export function groupStartSubmission(
  submission: ComposerSubmission,
  agentIds: readonly string[]
): ComposerSubmission {
  const mentioned = submission.mentions.flatMap((mention) =>
    mention.kind === 'agent' ? [mention.agentId] : []
  )
  return {
    ...submission,
    mentions: [...new Set([...agentIds, ...mentioned])].map((agentId) => ({
      kind: 'agent' as const,
      agentId,
    })),
  }
}

/** A model choice as one menu id, so a radio group can hold it. */
export function modelChoiceId(choice: ApiModelChoice): string {
  return `${choice.connectionRef}::${choice.providerModel}`
}

/** The projects a new conversation can start in: the workspace's active ones, in their order. */
export function newConversationProjects(
  projects: readonly ProjectSummary[]
): readonly ProjectSummary[] {
  return projects
    .filter((project) => project.lifecycleState === 'active')
    .toSorted((left, right) => left.sortOrder - right.sortOrder)
}

/**
 * The new-conversation draft after a topic start settles: cleared only when the start returned a
 * conversation in the workspace it began in and the draft still holds the text that was sent.
 * A start that lost its workspace (`created` false) or text typed since is left alone.
 */
export function newConversationDraftAfterStart(
  created: boolean,
  currentDraft: string,
  sentBodyText: string
): string | undefined {
  return created && currentDraft.trim() === sentBodyText ? '' : undefined
}
