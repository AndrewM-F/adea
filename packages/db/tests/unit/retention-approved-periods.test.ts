import { describe, expect, test } from 'bun:test'

import {
  APPROVED_RETENTION_PERIODS,
  evaluateRetentionDeletion,
  parseRetentionPeriods,
  RETENTION_CATEGORIES,
  type RetentionCandidate,
  type RetentionCategory,
} from '../../src/retention-policy'

/**
 * The periods selected for general release (#1221, https://adea.dev/docs/decisions/adea/adr-050-retention-periods/).
 * Subjects, holds and the clock are disposable fixtures.
 */

const DAY = 86_400_000
const ANCHOR = '2026-01-01T00:00:00.000Z'
const at = (days: number) => new Date(Date.parse(ANCHOR) + days * DAY).toISOString()

function candidate(
  category: RetentionCategory,
  overrides: Partial<RetentionCandidate> = {}
): RetentionCandidate {
  return {
    category,
    subjectId: 'fixture-subject-1',
    anchorAt: ANCHOR,
    holds: [],
    activeReferenceCount: 0,
    reconciliationOpen: false,
    authorization: {
      id: 'fixture-request-1',
      grantedAt: ANCHOR,
      expiresAt: '2027-12-31T00:00:00.000Z',
      revokedAt: null,
    },
    ...overrides,
  }
}

function decide(
  category: RetentionCategory,
  now: string,
  overrides: Partial<RetentionCandidate> = {}
) {
  return evaluateRetentionDeletion({
    candidate: candidate(category, overrides),
    periods: APPROVED_RETENTION_PERIODS,
    receipts: [],
    trustedExecutors: new Map(),
    coverageInventory: {},
    now,
  })
}

describe('approved retention periods', () => {
  test('are the selected days, frozen, and valid operator configuration', () => {
    expect(APPROVED_RETENTION_PERIODS).toEqual({
      messages: 30,
      contexts: 30,
      native_transcripts: null,
      receipts: 90,
      artifacts: null,
      memory: null,
      logs: 90,
      backups: 35,
    })
    expect(Object.isFrozen(APPROVED_RETENTION_PERIODS)).toBe(true)
    expect(parseRetentionPeriods({ ...APPROVED_RETENTION_PERIODS })).toEqual(
      APPROVED_RETENTION_PERIODS
    )
  })

  test('each period runs until its last day and no longer', () => {
    for (const category of RETENTION_CATEGORIES) {
      const days = APPROVED_RETENTION_PERIODS[category]
      if (days === null) continue
      expect(decide(category, at(days))).not.toEqual({
        outcome: 'refused',
        reason: 'retention_period_running',
      })
      expect(decide(category, new Date(Date.parse(at(days)) - 1).toISOString())).toEqual({
        outcome: 'refused',
        reason: 'retention_period_running',
      })
    }
  })

  test('user-owned categories stay unset and refuse deletion by period', () => {
    for (const category of ['native_transcripts', 'artifacts', 'memory'] as const)
      expect(decide(category, at(10_000))).toEqual({ outcome: 'refused', reason: 'policy_unset' })
  })

  test('an active legal hold overrides every expired period', () => {
    for (const category of RETENTION_CATEGORIES) {
      if (APPROVED_RETENTION_PERIODS[category] === null) continue
      const held = { holds: [{ id: 'fixture-legal-hold', releasedAt: null }] }
      expect(decide(category, at(10_000), held)).toEqual({
        outcome: 'refused',
        reason: 'hold_active',
      })
      const released = { holds: [{ id: 'fixture-legal-hold', releasedAt: at(5_000) }] }
      expect(decide(category, at(10_000), released)).not.toEqual({
        outcome: 'refused',
        reason: 'hold_active',
      })
    }
  })

  test('backups are removed only by backup expiry once their period ends', () => {
    expect(decide('backups', at(35))).toEqual({
      outcome: 'pending',
      blockers: [{ kind: 'backup_expiry' }],
    })
  })
})
