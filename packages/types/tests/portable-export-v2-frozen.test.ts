import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'

import {
  canonicalPortableJson,
  PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS,
  PORTABLE_WORKSPACE_EXPORT_V1_EXCLUSIONS,
} from '@adea-ai/types/portable-export'

import frozenLedger from './fixtures/portable-export-v2-ledger.frozen.json'

// The version-2 exclusion ledger is part of the serialized format, as version 1's is: every
// version-2 document carries it verbatim, so editing the constant would make every bundle
// already written fail validation. The fixture is captured once and never derived from the
// constant. Changing the ledger is a format migration: add a version 3 rather than edit this.
const FROZEN_LEDGER_SHA256 = 'c0db72a1363f2cae688099e0bbc78b2482ee1581ec83f19512805e392b882733'

describe('frozen version-2 portable export ledger', () => {
  test('the frozen fixture is the captured ledger', () => {
    expect(frozenLedger).toHaveLength(15)
    expect(createHash('sha256').update(canonicalPortableJson(frozenLedger)).digest('hex')).toBe(
      FROZEN_LEDGER_SHA256
    )
  })

  test('the current ledger constant still equals the frozen ledger byte for byte', () => {
    expect(canonicalPortableJson(PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS)).toBe(
      canonicalPortableJson(frozenLedger)
    )
  })

  test('it names the same classes as version 1, so an import reports the same domains', () => {
    expect(PORTABLE_WORKSPACE_EXPORT_EXCLUSIONS.map((entry) => entry.class)).toEqual(
      PORTABLE_WORKSPACE_EXPORT_V1_EXCLUSIONS.map((entry) => entry.class)
    )
  })
})
