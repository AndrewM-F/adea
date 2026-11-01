import { describe, expect, test } from 'bun:test'

import { assertMigrationHistoryCompatible } from '../../src/migration-history-preflight'

const candidate = [{ folderMillis: 1, hash: 'new' }]

describe('rewritten migration hint', () => {
  test('tells a development database that ran the earlier 0073 to 0076 to reset', () => {
    expect(() =>
      assertMigrationHistoryCompatible([{ id: 74, hash: 'old', created_at: 1 }], candidate)
    ).toThrow(/reset your dev DB/)
  })

  test('adds no hint for other unmatched rows', () => {
    expect(() =>
      assertMigrationHistoryCompatible([{ id: 12, hash: 'old', created_at: 1 }], candidate)
    ).toThrow(/does not match a candidate migration$/)
  })
})
