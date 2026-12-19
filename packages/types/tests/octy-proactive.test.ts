import { describe, expect, test } from 'bun:test'

import {
  decodeOctySuggestion,
  encodeOctySuggestion,
  octyProactiveIdempotencyKey,
  octyProactiveKindOf,
  octyProactiveSenderId,
  parseOctyProactive,
} from '../src/octy-proactive'

describe("Octy's own messages (adea#446)", () => {
  test('an occurrence is a known kind and a short key, nothing else', () => {
    expect(parseOctyProactive({ kind: 'brief', key: '2026-12-19' })).toEqual({
      kind: 'brief',
      key: '2026-12-19',
    })
    expect(parseOctyProactive({ kind: 'memo', key: 'x' })).toBeUndefined()
    expect(parseOctyProactive({ kind: 'brief', key: 'has spaces' })).toBeUndefined()
    expect(parseOctyProactive({ kind: 'brief', key: 'x'.repeat(97) })).toBeUndefined()
    expect(parseOctyProactive({ kind: 'brief', key: 'x', extra: 1 })).toBeUndefined()
    expect(parseOctyProactive(['brief', 'x'])).toBeUndefined()
  })

  test('the sender and key name the occurrence, and only octy.* senders are read as one', () => {
    const ref = { kind: 'suggestion', key: 's-1a2b3c4d' } as const
    expect(octyProactiveSenderId(ref.kind)).toBe('octy.suggestion')
    expect(octyProactiveIdempotencyKey(ref)).toBe('octy-suggestion:s-1a2b3c4d')
    expect(octyProactiveKindOf('octy.check_in')).toBe('check_in')
    expect(octyProactiveKindOf('octy.anything')).toBeUndefined()
    expect(octyProactiveKindOf('restored-history')).toBeUndefined()
    expect(octyProactiveKindOf(undefined)).toBeUndefined()
  })

  test('a suggestion round-trips, bounded, and anything else is not one', () => {
    const text = encodeOctySuggestion({
      title: `  ${'T'.repeat(300)} `,
      why: 'It failed twice.',
      firstStep: '  ',
    })
    const decoded = decodeOctySuggestion(text)
    expect(decoded?.title).toHaveLength(200)
    expect(decoded).not.toHaveProperty('firstStep')
    expect(decodeOctySuggestion('not json')).toBeUndefined()
    expect(decodeOctySuggestion(JSON.stringify({ title: ' ', why: 'x' }))).toBeUndefined()
    expect(decodeOctySuggestion(undefined)).toBeUndefined()
  })
})
