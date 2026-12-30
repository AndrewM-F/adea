import { foldSearchText } from '@adea-ai/ui/lib/text'
import type { AgentSummary, ConversationParticipantRef } from '@adea-ai/types'

/** The most Agents the @ list offers for one query. */
export const AGENT_MENTION_SUGGESTION_LIMIT = 5

/** Text as matching compares it: lower-cased, an accent spelled one way however it was typed. */
export const normalText = (text: string) => text.normalize('NFC').toLocaleLowerCase()

/**
 * A subsequence matcher for one query, over text already passed through `normalText`. Lower-casing the
 * query once per keystroke and each candidate once per list (not once per keystroke) is what keeps
 * filtering thousands of destinations cheap.
 */
export function fuzzyMatcher(query: string): (lowerCandidate: string) => boolean {
  const needle = normalText(query.trim())
  if (!needle) return () => true
  return (target) => {
    if (target.length < needle.length) return false
    let cursor = 0
    for (let index = 0; index < target.length; index += 1)
      if (target[index] === needle[cursor] && ++cursor === needle.length) return true
    return false
  }
}

// Latin letters and digits only: scripts written without spaces put a mention against the next word.
const WORD_START = /^[\p{Script=Latin}\p{N}_]/u
const WORD_END = /[\p{Script=Latin}\p{N}_]$/u

/** Where the @ still being typed at the end of a draft starts; undefined when there is none. */
export function openMentionStart(draft: string): number | undefined {
  // The last @ that starts a word: an earlier mention, or an email address, is finished text.
  const match = draft.match(/^(?:[\s\S]*\s)?(?=@[^\n]*$)/)
  return match?.[0].length
}

/** Each Agent's name folded once for the @ list, parallel to `agents`. */
export function foldAgentNames(agents: readonly AgentSummary[]): readonly string[] {
  return agents.map(({ name }) => foldSearchText(name))
}

/** The first Agents whose folded name contains the query, in catalog order. */
export function matchAgentMentions(
  agents: readonly AgentSummary[],
  foldedNames: readonly string[],
  query: string,
  limit = AGENT_MENTION_SUGGESTION_LIMIT
): readonly AgentSummary[] {
  const needle = foldSearchText(query)
  const matched: AgentSummary[] = []
  for (let index = 0; index < agents.length && matched.length < limit; index += 1) {
    if (foldedNames[index]!.includes(needle)) matched.push(agents[index]!)
  }
  return matched
}

export function parseAgentMentions(
  text: string,
  agents: readonly AgentSummary[]
): readonly ConversationParticipantRef[] {
  const normalized = text.toLocaleLowerCase()
  const foldedNames = agents.map(({ name }) => name.toLocaleLowerCase())
  const mentioned = new Set<string>()
  // Each @ names the longest name that fits it, so @Samantha never also asks Sam; one inside a word
  // (an email address), or that runs on into a longer word, names nobody.
  for (let at = normalized.indexOf('@'); at !== -1; at = normalized.indexOf('@', at + 1)) {
    if (WORD_END.test(normalized.slice(Math.max(at - 2, 0), at))) continue
    let longest = ''
    for (let index = 0; index < agents.length; index += 1) {
      const name = foldedNames[index]!
      if (
        name.length > longest.length &&
        normalized.startsWith(name, at + 1) &&
        !WORD_START.test(normalized.slice(at + 1 + name.length, at + 3 + name.length))
      )
        longest = name
    }
    if (longest) mentioned.add(longest)
  }
  const matched: AgentSummary[] = []
  for (let index = 0; index < agents.length; index += 1)
    if (mentioned.has(foldedNames[index]!)) matched.push(agents[index]!)
  return matched
    .toSorted(
      (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
    )
    .map(({ id }) => Object.freeze({ agentId: id, kind: 'agent' as const }))
}
