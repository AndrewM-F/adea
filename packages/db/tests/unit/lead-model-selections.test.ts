import { describe, expect, test } from 'bun:test'
import {
  parseRequestedPayer,
  parseRequestedRoleModelSelections,
  sameRequestedRoleModelSelections,
} from '../../src/lead-model-selections'
const lead = { selectionRef: `msel_${'a'.repeat(32)}`, selectionRevision: 1 }
const child = { selectionRef: `msel_${'b'.repeat(32)}`, selectionRevision: 2 }
describe('canonical requested role model choices', () => {
  test('requested references reject trailing line terminators for either role', () => {
    for (const role of ['lead', 'child'])
      for (const suffix of ['\n', '\r', '\r\n', '\u2028', '\u2029'])
        expect(() =>
          parseRequestedRoleModelSelections({
            [role]: { ...lead, selectionRef: lead.selectionRef + suffix },
          })
        ).toThrow('Invalid requested model selections')
  })
  test('omission preserves defaults and explicit child never inherits lead', () => {
    expect(parseRequestedRoleModelSelections(undefined)).toBeUndefined()
    expect(parseRequestedRoleModelSelections({ lead })).toEqual({ lead })
    expect(parseRequestedRoleModelSelections({ child })).toEqual({ child })
    const both = parseRequestedRoleModelSelections({ child, lead })!
    expect(both).toEqual({ lead, child })
    expect(Object.isFrozen(both)).toBe(true)
    expect(Object.isFrozen(both.lead)).toBe(true)
  })
  test('exact choices replay across key order and changes conflict', () => {
    expect(sameRequestedRoleModelSelections({ lead, child }, { child, lead })).toBe(true)
    expect(sameRequestedRoleModelSelections(undefined, { lead })).toBe(false)
    expect(
      sameRequestedRoleModelSelections({ lead }, { lead: { ...lead, selectionRevision: 2 } })
    ).toBe(false)
    expect(sameRequestedRoleModelSelections({ lead }, { lead: child })).toBe(false)
    expect(sameRequestedRoleModelSelections({ lead }, { child: lead })).toBe(false)
  })
  test('rejects empty roles, snapshots, auth, missing pins and unsafe revisions', () => {
    for (const input of [
      null,
      {},
      [],
      { direct: lead },
      { lead: null },
      { lead: { ...lead, secret: 'canary' } },
      { lead: { ...lead, selectionRevision: 0 } },
      { lead: { ...lead, selectionRevision: 1.5 } },
      { lead: { ...lead, selectionRevision: Number.MAX_SAFE_INTEGER + 1 } },
      { lead: { selectionRef: lead.selectionRef } },
      { lead: { ...lead, selectionRef: 'mconn_' + 'a'.repeat(32) } },
    ])
      expect(() => parseRequestedRoleModelSelections(input)).toThrow(
        'Invalid requested model selections'
      )
  })
})

describe('requested payer constraints', () => {
  test('keeps an omitted payer absent and canonicalizes each funding choice', () => {
    expect(parseRequestedPayer(undefined)).toBeUndefined()
    for (const fundingSource of ['byo_api', 'external_subscription', 'hq_managed'] as const) {
      const input = { fundingSource }
      const payer = parseRequestedPayer(input)
      expect(payer).toEqual(input)
      expect(payer).not.toBe(input)
      expect(Object.isFrozen(payer)).toBe(true)
    }
  })

  test('rejects unrecognized funding choices instead of defaulting to another payer', () => {
    for (const input of [null, {}, { fundingSource: 'unsupported' }]) {
      expect(() => parseRequestedPayer(input)).toThrow('Invalid requested payer')
    }
  })
})
