import type { AgentSummary, ConversationParticipantRef } from '@adea-ai/types'

export function fuzzySearchMatch(candidate: string, query: string) {
  return fuzzyMatcher(query)(candidate.toLocaleLowerCase())
}

/**
 * A subsequence matcher for one query, over text that is already lower-cased. Lower-casing the
 * query once per keystroke and each candidate once per list (not once per keystroke) is what keeps
 * filtering thousands of destinations cheap.
 */
export function fuzzyMatcher(query: string): (lowerCandidate: string) => boolean {
  const needle = query.trim().toLocaleLowerCase()
  if (!needle) return () => true
  return (target) => {
    if (target.length < needle.length) return false
    let cursor = 0
    for (let index = 0; index < target.length; index += 1)
      if (target[index] === needle[cursor] && ++cursor === needle.length) return true
    return false
  }
}

export function parseAgentMentions(
  text: string,
  agents: readonly AgentSummary[]
): readonly ConversationParticipantRef[] {
  const normalized = text.toLocaleLowerCase()
  return agents
    .filter(({ name }) => normalized.includes(`@${name.toLocaleLowerCase()}`))
    .toSorted(
      (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
    )
    .map(({ id }) => Object.freeze({ agentId: id, kind: 'agent' as const }))
}
