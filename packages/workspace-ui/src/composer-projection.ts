import { foldSearchText } from '@adea-ai/ui/lib/text'
import type { AgentSummary, ArtifactSummary, ConversationParticipantRef } from '@adea-ai/types'

import { AGENT_MENTION_SUGGESTION_LIMIT } from './workspace-text-match'

/** Lower-case text matched at a word boundary, as `parseAgentMentions` does. */
const WORD_START = /^[\p{Script=Latin}\p{N}_]/u
const WORD_END = /[\p{Script=Latin}\p{N}_]$/u
const WHITESPACE = /\s/

/** Whether two short lists hold the same entries, without allocating a key or joined string. */
export function sameSequence<T>(previous: readonly T[], next: readonly T[]): boolean {
  if (previous === next) return true
  if (previous.length !== next.length) return false
  for (let index = 0; index < previous.length; index += 1)
    if (previous[index] !== next[index]) return false
  return true
}

/**
 * The fields an Artifact option shows. Equals when a refresh brings an equal object so keyed rows
 * keep their DOM and attachment projection instead of rebuilding every row.
 */
export function sameArtifactOption(previous: ArtifactSummary, next: ArtifactSummary): boolean {
  return (
    previous.id === next.id &&
    previous.filename === next.filename &&
    previous.availability === next.availability &&
    previous.deletionState === next.deletionState &&
    previous.mediaType === next.mediaType &&
    previous.sizeBytes === next.sizeBytes
  )
}

export function sameArtifactAttachment(
  previous: ArtifactSummary | undefined,
  next: ArtifactSummary | undefined
): boolean {
  if (previous === undefined || next === undefined) return previous === next
  return sameArtifactOption(previous, next)
}

export type MentionCatalog = {
  agents: readonly AgentSummary[]
  foldedNames?: readonly string[]
  lowerNames?: readonly string[]
}

export type MentionQueryCache = {
  query?: string
  folded?: string
}

const sameAgentNames = (previous: MentionCatalog, next: readonly AgentSummary[]): boolean => {
  const before = previous.agents
  if (before === next) return true
  if (before.length !== next.length) return false
  for (let index = 0; index < before.length; index += 1)
    if (before[index]!.name !== next[index]!.name) return false
  return true
}

/**
 * The mention catalog for an Agent list. An unchanged refresh comparing equal names (even with new
 * Agent objects) keeps the folded and lower-cased names beside the current objects, so a catalog
 * read never refolds hundreds of names until one actually changed.
 */
export function mentionCatalogFor(
  previous: MentionCatalog | undefined,
  agents: readonly AgentSummary[]
): MentionCatalog {
  if (previous && sameAgentNames(previous, agents)) {
    if (previous.agents !== agents) previous.agents = agents
    return previous
  }
  return { agents }
}

/**
 * The folded names used by the @ list, computed on first open. Building them also keeps the plain
 * lower-cased names a send parses with, so opening the list before sending avoids a second pass.
 */
export function mentionFoldedNames(catalog: MentionCatalog): readonly string[] {
  if (catalog.foldedNames) return catalog.foldedNames
  const agents = catalog.agents
  const folded: string[] = []
  if (catalog.lowerNames) {
    for (let index = 0; index < agents.length; index += 1)
      folded.push(foldSearchText(agents[index]!.name))
    catalog.foldedNames = folded
    return folded
  }
  const lower: string[] = []
  for (let index = 0; index < agents.length; index += 1) {
    const name = agents[index]!.name
    folded.push(foldSearchText(name))
    lower.push(name.toLocaleLowerCase())
  }
  catalog.foldedNames = folded
  catalog.lowerNames = lower
  return folded
}

function mentionLowerNames(catalog: MentionCatalog): readonly string[] {
  if (catalog.lowerNames) return catalog.lowerNames
  const agents = catalog.agents
  const lower: string[] = []
  for (let index = 0; index < agents.length; index += 1)
    lower.push(agents[index]!.name.toLocaleLowerCase())
  catalog.lowerNames = lower
  return lower
}

/** The first Agents whose folded name contains the query, in catalog order. */
export function matchMentionAgents(
  catalog: MentionCatalog,
  query: string,
  queryCache: MentionQueryCache,
  limit = AGENT_MENTION_SUGGESTION_LIMIT
): readonly AgentSummary[] {
  let needle = queryCache.folded
  if (queryCache.query !== query || needle === undefined) {
    queryCache.query = query
    needle = foldSearchText(query)
    queryCache.folded = needle
  }
  const foldedNames = mentionFoldedNames(catalog)
  const agents = catalog.agents
  const matched: AgentSummary[] = []
  for (let index = 0; index < agents.length && matched.length < limit; index += 1)
    if (foldedNames[index]!.includes(needle)) matched.push(agents[index]!)
  return matched
}

/** Who a text mentions, with the Agent names lower-cased once per catalog instead of per send. */
export function parseMentionRefs(
  text: string,
  catalog: MentionCatalog
): readonly ConversationParticipantRef[] {
  if (!text.includes('@')) return []
  const normalized = text.toLocaleLowerCase()
  const lowerNames = mentionLowerNames(catalog)
  const agents = catalog.agents
  const mentioned = new Set<string>()
  // Each @ names the longest name that fits it, so @Samantha never also asks Sam; one inside a word
  // (an email address), or that runs on into a longer word, names nobody.
  for (let at = normalized.indexOf('@'); at !== -1; at = normalized.indexOf('@', at + 1)) {
    if (WORD_END.test(normalized.slice(Math.max(at - 2, 0), at))) continue
    let longest = ''
    for (let index = 0; index < agents.length; index += 1) {
      const name = lowerNames[index]!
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
    if (mentioned.has(lowerNames[index]!)) matched.push(agents[index]!)
  return matched
    .toSorted(
      (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
    )
    .map(({ id }) => Object.freeze({ agentId: id, kind: 'agent' as const }))
}

/**
 * Where the @ still being typed at the end of a draft starts; undefined when there is none. Equal to
 * `openMentionStart`, but reads only the draft's last line backwards instead of running a greedy
 * whole-draft regular expression on every keystroke.
 */
export function openMentionStartAt(draft: string): number | undefined {
  const lineStart = draft.lastIndexOf('\n') + 1
  if (lineStart >= draft.length) return undefined
  for (let at = draft.lastIndexOf('@'); at >= lineStart; at = draft.lastIndexOf('@', at - 1)) {
    if (at === 0 || WHITESPACE.test(draft.charAt(at - 1))) return at
  }
  return undefined
}
