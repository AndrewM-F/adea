import { describe, expect, test } from 'bun:test'
import { parseRequestedRoleModelSelections } from '../../src/lead-model-selections'
import { sameLeadAudience, sameStoredRequestedModelSelections } from '../../src/lead-turns-hot'

const AUDIENCE = [`agent:${'a'.repeat(36)}`, `user:${'u'.repeat(36)}`]

describe('lead turn hot-path comparisons', () => {
  test('audience equality checks code-unit order without serializing or copying', async () => {
    const left = [...AUDIENCE]
    const right = [...AUDIENCE]
    expect(sameLeadAudience(left, right)).toBe(true)
    expect(sameLeadAudience([...AUDIENCE].toReversed(), right)).toBe(false)
    expect(sameLeadAudience([AUDIENCE[0]!], right)).toBe(false)
    expect(sameLeadAudience([`agent:${'x'.repeat(36)}`, AUDIENCE[1]!], right)).toBe(false)
  })

  test('stored requested selections compare canonically without serializing', async () => {
    const lead = { selectionRef: `msel_${'a'.repeat(32)}`, selectionRevision: 2 }
    const child = { selectionRef: `msel_${'b'.repeat(32)}`, selectionRevision: 1 }
    const requested = parseRequestedRoleModelSelections({ lead, child })
    expect(sameStoredRequestedModelSelections({ child, lead }, requested)).toBe(true)
    expect(
      sameStoredRequestedModelSelections(
        { child, lead: { ...lead, selectionRevision: 3 } },
        requested
      )
    ).toBe(false)
    expect(sameStoredRequestedModelSelections(null, requested)).toBe(false)
    expect(sameStoredRequestedModelSelections(null, undefined)).toBe(true)
    expect(sameStoredRequestedModelSelections(undefined, requested)).toBe(false)
    expect(() =>
      sameStoredRequestedModelSelections({ lead: { ...lead, extra: 1 } }, requested)
    ).toThrow('Invalid requested model selections')
    expect(() => sameStoredRequestedModelSelections({ lead, extra: true }, requested)).toThrow(
      'Invalid requested model selections'
    )
  })
})
