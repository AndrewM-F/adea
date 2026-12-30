import { describe, expect, spyOn, test } from 'bun:test'
import { foldSearchText } from '@adea-ai/ui/lib/text'
import type { AgentSummary } from '@adea-ai/types'

import {
  AGENT_MENTION_SUGGESTION_LIMIT,
  foldAgentNames,
  matchAgentMentions,
  parseAgentMentions,
} from '../../src/workspace-text-match'

const departments = [
  'Research',
  'Release',
  'Runtime',
  'Review',
  'Build',
  'Deploy',
  'Support',
  'Design',
  'Data',
  'Docs',
  'Finance',
  'Legal',
]

const manyAgents = Array.from(
  { length: 480 },
  (_, index) =>
    ({
      id: `agent-${index}`,
      name: `${index % 13 === 0 ? 'Zoé' : departments[index % departments.length]} Agent ${String(index).padStart(4, '0')}`,
    }) as AgentSummary
)
const duplicateAgents = [
  { id: '1a2b-x', name: 'Rhea' },
  { id: 'other', name: 'Octy' },
  { id: '9f8e-y', name: 'Rhea' },
  { id: 'zoe', name: 'Zoé Laurent' },
] as AgentSummary[]
const agents = [...duplicateAgents, ...manyAgents]

describe('Agent mention suggestion matching', () => {
  test('keeps catalog order, the first five, and accent/case-insensitive matching', () => {
    const folded = foldAgentNames(agents)
    const queries = [
      '',
      'r',
      're',
      'release',
      'release agent 001',
      'zoe',
      'zoé',
      'ZOE',
      'RHEA',
      '  release  ',
      'not-an-agent',
    ]
    for (const query of queries) {
      const expected = agents
        .filter(({ name }) => foldSearchText(name).includes(foldSearchText(query)))
        .slice(0, AGENT_MENTION_SUGGESTION_LIMIT)
      expect(matchAgentMentions(agents, folded, query).map(({ id }) => id)).toEqual(
        expected.map(({ id }) => id)
      )
    }
    expect(matchAgentMentions(agents, folded, '').map(({ name }) => name)).toEqual(
      agents.slice(0, 5).map(({ name }) => name)
    )
    expect(matchAgentMentions(agents, folded, 'rhea').map(({ id }) => id)).toEqual([
      '1a2b-x',
      '9f8e-y',
    ])
    expect(matchAgentMentions(agents, folded, 'zoe l').map(({ id }) => id)).toEqual(['zoe'])
    expect(matchAgentMentions(agents, folded, 'not-an-agent')).toEqual([])
  })

  test('folds each catalog name once, then only each query during rapid updates', () => {
    let nameReads = 0
    const catalog = manyAgents.map(
      ({ id, name }) =>
        ({
          id,
          get name() {
            nameReads += 1
            return name
          },
        }) as AgentSummary
    )
    let foldCalls = 0
    let filterCalls = 0
    const originalNormalize = String.prototype.normalize
    const originalFilter = Array.prototype.filter
    const normalize = spyOn(String.prototype, 'normalize').mockImplementation(function (
      this: string,
      form?: NormalizationForm
    ) {
      foldCalls += 1
      return originalNormalize.call(this, form)
    })
    try {
      const folded = foldAgentNames(catalog)
      expect(foldCalls).toBe(catalog.length)
      expect(nameReads).toBe(catalog.length)
      expect(folded).toHaveLength(catalog.length)

      nameReads = 0
      foldCalls = 0
      const filter = spyOn(Array.prototype, 'filter').mockImplementation(function (
        this: unknown[],
        ...args: unknown[]
      ) {
        filterCalls += 1
        return originalFilter.apply(this, args as [unknown, unknown])
      })
      try {
        const queries = Array.from({ length: 60 }, (_, index) =>
          index % 3 === 0 ? 'zzzz' : index % 3 === 1 ? `release agent 0${index % 10}` : 'zoé'
        )
        const results = queries.map((query) => matchAgentMentions(catalog, folded, query))
        expect(nameReads).toBe(0)
        expect(foldCalls).toBe(queries.length)
        expect(filterCalls).toBe(0)
        expect(results.every((result) => result.length <= AGENT_MENTION_SUGGESTION_LIMIT)).toBe(
          true
        )
      } finally {
        filter.mockRestore()
      }
    } finally {
      normalize.mockRestore()
    }
  })
})

describe('Agent mention parsing', () => {
  test('lower-cases each Agent name once regardless of how many mentions are typed', () => {
    const mentionedIndexes = Array.from(
      { length: 30 },
      (_, index) => (index * 17) % manyAgents.length
    )
    const text =
      mentionedIndexes
        .map(
          (index, position) => `Please ask @${manyAgents[index]!.name} to review item ${position}.`
        )
        .join(' ') + ' Also @unknown and info@example.com.'
    let lowerCalls = 0
    const originalLower = String.prototype.toLocaleLowerCase
    const lower = spyOn(String.prototype, 'toLocaleLowerCase').mockImplementation(function (
      this: string,
      locales?: string | string[],
      options?: Intl.CollatorOptions
    ) {
      lowerCalls += 1
      return originalLower.call(this, locales, options)
    })
    let result: ReturnType<typeof parseAgentMentions>
    try {
      result = parseAgentMentions(text, manyAgents)
    } finally {
      lower.mockRestore()
    }
    const expected = [...new Set(mentionedIndexes.map((index) => manyAgents[index]!))]
      .toSorted(
        (left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)
      )
      .map(({ id }) => ({ agentId: id, kind: 'agent' as const }))
    expect(result).toEqual(expected)
    expect(lowerCalls).toBe(manyAgents.length + 1)
  })
})
