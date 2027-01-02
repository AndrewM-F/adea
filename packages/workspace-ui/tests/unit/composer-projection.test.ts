import { describe, expect, test } from 'bun:test'
import { foldSearchText } from '@adea-ai/ui/lib/text'
import type { AgentSummary, ArtifactSummary } from '@adea-ai/types'

import {
  matchMentionAgents,
  mentionCatalogFor,
  mentionFoldedNames,
  openMentionStartAt,
  parseMentionRefs,
  sameArtifactAttachment,
  sameArtifactOption,
  sameSequence,
  type MentionQueryCache,
} from '../../src/composer-projection'
import {
  matchAgentMentions,
  openMentionStart,
  parseAgentMentions,
} from '../../src/workspace-text-match'

const agents = [
  { id: 'rhea-1', name: 'Rhea' },
  { id: 'octy', name: 'Octy' },
  { id: 'rhea-2', name: 'Rhea' },
  { id: 'zoe', name: 'Zoé Laurent' },
  { id: 'sam', name: 'Sam' },
  { id: 'samantha', name: 'Samantha' },
  { id: 'ada', name: 'Ada Lovelace' },
  { id: 'release-1', name: 'Release Agent 0013' },
  { id: 'emoji', name: 'Zoé 🚀' },
] as AgentSummary[]

describe('openMentionStartAt', () => {
  test('matches the publishing regex across edge cases and exhaustive short drafts', () => {
    const alphabet = ['@', 'a', ' ', '\n', '\t', '\r', '\u00a0', 'é']
    const cases = new Set<string>([
      '',
      '@',
      ' ',
      ' @',
      'a@',
      'a @',
      '@a',
      'a @b',
      'a@b',
      '@a@b',
      'a @b @c',
      'a @b\nc',
      'a @b\n@c',
      '\n@b',
      'a\r@b',
      'a\u00a0@b',
      'a\t@b',
      'a @b\n',
      'a\n\n@b',
      'same line @mention and more',
      'line one\nline two @mention',
      'emoji 🚀 @mention',
    ])
    for (const one of alphabet)
      for (const two of alphabet) {
        cases.add(one + two)
      }
    for (const one of alphabet)
      for (const two of alphabet)
        for (const three of alphabet) {
          cases.add(one + two + three)
        }
    for (const one of alphabet)
      for (const two of alphabet)
        for (const three of alphabet)
          for (const four of alphabet) {
            cases.add(one + two + three + four)
          }
    let seed = 0x12345678
    const next = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed
    }
    for (let index = 0; index < 2_000; index += 1) {
      const length = next() % 32
      let draft = ''
      for (let at = 0; at < length; at += 1) draft += alphabet[next() % alphabet.length]!
      cases.add(draft)
    }
    const mismatches: {
      draft: string
      expected: number | undefined
      actual: number | undefined
    }[] = []
    for (const draft of cases) {
      const expected = openMentionStart(draft)
      const actual = openMentionStartAt(draft)
      if (actual !== expected) mismatches.push({ draft, expected, actual })
    }
    expect(mismatches).toEqual([])
  })
})

describe('mention catalog projection', () => {
  test('matches suggestion matching across queries and reuses folded names on equal refresh', () => {
    const catalog = mentionCatalogFor(undefined, agents)
    const folded = mentionFoldedNames(catalog)
    expect(folded).toEqual(agents.map(({ name }) => foldSearchText(name)))
    const queryCache: MentionQueryCache = {}
    const queries = [
      '',
      'rhea',
      'RHEA',
      'zoé',
      'zoe',
      'zoe l',
      'release',
      '  release  ',
      'agent 0013',
      'not-an-agent',
      'é',
      '🚀',
    ]
    for (const query of queries) {
      expect(matchMentionAgents(catalog, query, queryCache).map(({ id }) => id)).toEqual(
        matchAgentMentions(agents, folded, query).map(({ id }) => id)
      )
    }

    const cloned = agents.map((agent) => ({ ...agent }))
    const reused = mentionCatalogFor(catalog, cloned)
    expect(reused).toBe(catalog)
    expect(reused.agents).toBe(cloned)
    expect(reused.foldedNames).toBe(folded)
    const foldedQuery = queryCache.folded
    for (const query of queries) {
      expect(matchMentionAgents(reused, query, queryCache).map(({ id }) => id)).toEqual(
        matchAgentMentions(cloned, folded, query).map(({ id }) => id)
      )
    }
    expect(queryCache.folded).toBe(foldedQuery)

    const renamed = cloned.map((agent, index) =>
      index === 0 ? { ...agent, name: 'Rhea Prime' } : agent
    )
    const rebuilt = mentionCatalogFor(reused, renamed)
    expect(rebuilt).not.toBe(reused)
    expect(rebuilt.foldedNames).toBeUndefined()
    const rebuiltFolded = mentionFoldedNames(rebuilt)
    expect(rebuiltFolded[0]).toBe('rhea prime')
  })

  test('parses mentions exactly like parseAgentMentions and reuses lower-cased names', () => {
    const texts = [
      '',
      'No mentions here.',
      '@Rhea',
      'Ask @Rhea and @Zoé Laurent to review.',
      'ask @rhea, @RHEA and @zoé',
      '@Sam and @Samantha',
      '@Samantha and @Sam',
      'mail me@example.com and @Octy',
      'hi @Rhea! @Ada Lovelace?',
      '@Rhea2 and @Rhea_ and @Rhea',
      'line one @Octy\nline two @Rhea',
      '@Zoé 🚀 and @Zoe',
      '@unknown and @Release Agent 0013 plus @Ada Lovelace',
      '@Rhea @Rhea @Rhea',
    ]
    const catalog = mentionCatalogFor(undefined, agents)
    for (const text of texts) {
      expect(parseMentionRefs(text, catalog)).toEqual(parseAgentMentions(text, agents))
    }
    const cloned = agents.map((agent) => ({ ...agent }))
    const reused = mentionCatalogFor(catalog, cloned)
    expect(reused.lowerNames).toBe(catalog.lowerNames)
    for (const text of texts) {
      const expected = parseAgentMentions(text, cloned)
      const actual = parseMentionRefs(text, reused)
      expect(actual).toEqual(expected)
      for (const mention of actual) expect(Object.isFrozen(mention)).toBe(true)
    }
    const renamed = cloned.map((agent, index) =>
      index === 0 ? { ...agent, name: 'Rhea Prime' } : agent
    )
    const rebuilt = mentionCatalogFor(reused, renamed)
    expect(rebuilt.lowerNames).toBeUndefined()
    expect(parseMentionRefs('@Rhea Prime @Octy', rebuilt)).toEqual(
      parseAgentMentions('@Rhea Prime @Octy', renamed)
    )
  })
})

describe('artifact option identity', () => {
  const artifact = {
    id: 'artifact-1',
    filename: 'launch brief.md',
    availability: 'available',
    deletionState: 'active',
    mediaType: 'text/markdown',
    sizeBytes: 512,
  } as ArtifactSummary

  test('treats equal fields as unchanged and any shown field change as a new option', () => {
    expect(sameArtifactOption(artifact, { ...artifact })).toBe(true)
    expect(sameArtifactOption(artifact, { ...artifact, filename: 'other.md' })).toBe(false)
    expect(sameArtifactOption(artifact, { ...artifact, availability: 'pending' })).toBe(false)
    expect(sameArtifactOption(artifact, { ...artifact, deletionState: 'deleted' })).toBe(false)
    expect(sameArtifactOption(artifact, { ...artifact, mediaType: 'text/plain' })).toBe(false)
    expect(sameArtifactOption(artifact, { ...artifact, sizeBytes: 1024 })).toBe(false)
    expect(sameArtifactOption(artifact, { ...artifact, id: 'artifact-2' })).toBe(false)
    expect(sameArtifactAttachment(undefined, undefined)).toBe(true)
    expect(sameArtifactAttachment(artifact, undefined)).toBe(false)
    expect(sameArtifactAttachment(artifact, { ...artifact })).toBe(true)
    expect(sameSequence(['a', 'b'], ['a', 'b'])).toBe(true)
    expect(sameSequence(['a', 'b'], ['b', 'a'])).toBe(false)
    expect(sameSequence(['a'], ['a', 'b'])).toBe(false)
  })
})
