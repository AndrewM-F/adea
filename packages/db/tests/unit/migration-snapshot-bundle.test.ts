import { describe, expect, test } from 'bun:test'

import {
  compareMigrationSnapshotBundles,
  createMigrationSnapshotBundle,
  migrationSnapshotCaptureProfile,
  requireComparableSnapshotProvenance,
  requireMigrationSnapshotBundle,
  MigrationSnapshotProvenanceError,
  type MigrationSnapshotBundle,
  type MigrationSnapshotCaptureProfile,
} from '../../src/migration-snapshot-bundle'
import { MIGRATION_SNAPSHOT_CAPTURE_SUPPORTED_FAMILIES } from '../../src/migration-snapshot-capture'
import { MigrationSnapshotIdentityError } from '../../src/migration-snapshot-comparator'
import type {
  MigrationSnapshotDocument,
  MigrationSnapshotRecord,
  MigrationSnapshotSections,
} from '@adea-ai/types'
import {
  MIGRATION_SNAPSHOT_FORMAT_VERSION,
  MIGRATION_SNAPSHOT_MAX_ARRAY_WIDTH,
  MIGRATION_SNAPSHOT_MAX_IDENTIFIER_LENGTH,
  MIGRATION_SNAPSHOT_MAX_RECORDS_PER_SECTION,
  migrationSnapshotFamilies,
} from '@adea-ai/types'

// The bundle layer is pure and synthetic: every test builds frozen in-memory
// documents and asserts on provenance verdicts and comparator findings. No
// database, no wall clock, no file I/O is involved anywhere in this file.

const EARLIER = '2026-10-27T00:00:00.000Z'
const LATER = '2026-10-27T00:01:00.000Z'
const REHEARSAL = 'rehearsal-1219'

const DEFAULT_PROFILE = migrationSnapshotCaptureProfile()

const membership = (userId: string): MigrationSnapshotRecord => ({
  family: 'memberships',
  role: 'member',
  userId,
  workspaceId: 'wsp-1',
})

function section(records: MigrationSnapshotRecord[], truncated = false) {
  return Object.freeze({ records: Object.freeze(records), truncated })
}

function doc(input: {
  rehearsalId?: string
  sections?: MigrationSnapshotSections
  snapshotId: string
  source?: string
}): MigrationSnapshotDocument {
  return Object.freeze({
    identity: Object.freeze({
      formatVersion: MIGRATION_SNAPSHOT_FORMAT_VERSION,
      rehearsalId: input.rehearsalId ?? REHEARSAL,
      snapshotId: input.snapshotId,
      source: input.source ?? 'synthetic',
    }),
    sections: Object.freeze(input.sections ?? {}),
  })
}

function bundle(input: {
  capturedAt?: string
  profile?: MigrationSnapshotCaptureProfile
  rehearsalId?: string
  sections?: MigrationSnapshotSections
  snapshotId: string
  source?: string
}): MigrationSnapshotBundle {
  return createMigrationSnapshotBundle({
    capturedAt: input.capturedAt ?? EARLIER,
    document: doc(input),
    profile: input.profile ?? DEFAULT_PROFILE,
  })
}

describe('migrationSnapshotCaptureProfile', () => {
  test('defaults to the full supported family set and the maximum bound', () => {
    const profile = migrationSnapshotCaptureProfile()
    expect(profile.bound).toBe(MIGRATION_SNAPSHOT_MAX_RECORDS_PER_SECTION)
    expect([...profile.domains]).toEqual(
      [...MIGRATION_SNAPSHOT_CAPTURE_SUPPORTED_FAMILIES].toSorted()
    )
    expect(Object.isFrozen(profile)).toBe(true)
    expect(Object.isFrozen(profile.domains)).toBe(true)
  })

  test('canonicalizes the domain set so written order never changes a profile', () => {
    const first = migrationSnapshotCaptureProfile({
      requestedDomains: ['workspaces', 'memberships'],
    })
    const second = migrationSnapshotCaptureProfile({
      requestedDomains: ['memberships', 'workspaces'],
    })
    expect([...first.domains]).toEqual(['memberships', 'workspaces'])
    expect(first.domains).toEqual(second.domains)
    expect(first.bound).toBe(second.bound)
  })

  test('accepts a bound anywhere from 1 to the documented maximum', () => {
    expect(migrationSnapshotCaptureProfile({ bound: 1 }).bound).toBe(1)
    expect(
      migrationSnapshotCaptureProfile({ bound: MIGRATION_SNAPSHOT_MAX_RECORDS_PER_SECTION }).bound
    ).toBe(MIGRATION_SNAPSHOT_MAX_RECORDS_PER_SECTION)
  })

  test('refuses a malformed or out-of-range bound', () => {
    for (const bound of [0, -1, MIGRATION_SNAPSHOT_MAX_RECORDS_PER_SECTION + 1, 1.5, Number.NaN]) {
      expect(() => migrationSnapshotCaptureProfile({ bound })).toThrow(
        MigrationSnapshotProvenanceError
      )
      expect(() => migrationSnapshotCaptureProfile({ bound })).toThrow(
        /bound must be a safe integer between 1 and/
      )
    }
  })

  test('refuses a domain named twice instead of collapsing the ambiguity', () => {
    expect(() =>
      migrationSnapshotCaptureProfile({ requestedDomains: ['memberships', 'memberships'] })
    ).toThrow(/domain memberships is named more than once/)
  })

  test('refuses an unknown requested domain so incompleteness can never compare identical', () => {
    // The capture records an unknown requested domain `unknown` with reason
    // `unsupported_family` and drops its status, while the comparator only
    // iterates the known families: accepting the name here would let an
    // incomplete capture pair read `identical`. The profile fails closed
    // instead.
    expect(() =>
      migrationSnapshotCaptureProfile({ requestedDomains: ['memberships', 'not-a-family'] })
    ).toThrow(/domain not-a-family is not a capture-supported family/)
    expect(() => migrationSnapshotCaptureProfile({ requestedDomains: ['Migrations'] })).toThrow(
      MigrationSnapshotProvenanceError
    )
  })

  test('refuses malformed, oversized and over-wide domain names', () => {
    expect(() => migrationSnapshotCaptureProfile({ requestedDomains: [''] })).toThrow(
      /every domain must be a non-empty string/
    )
    expect(() => migrationSnapshotCaptureProfile({ requestedDomains: [' padded'] })).toThrow(
      /domain names must be at most/
    )
    expect(() =>
      migrationSnapshotCaptureProfile({
        requestedDomains: ['d'.repeat(MIGRATION_SNAPSHOT_MAX_IDENTIFIER_LENGTH + 1)],
      })
    ).toThrow(/domain names must be at most/)
    const tooWide = Array.from(
      { length: MIGRATION_SNAPSHOT_MAX_ARRAY_WIDTH + 1 },
      (_unused, index) => `domain-${String(index).padStart(2, '0')}`
    )
    expect(() => migrationSnapshotCaptureProfile({ requestedDomains: tooWide })).toThrow(
      new RegExp(`at most ${MIGRATION_SNAPSHOT_MAX_ARRAY_WIDTH} domains may be named`)
    )
  })
})

describe('createMigrationSnapshotBundle', () => {
  test('derives provenance identity from the document it wraps and freezes the result', () => {
    const created = bundle({
      sections: { memberships: section([membership('user-1')]) },
      snapshotId: 'snapshot-before',
    })
    expect(created.provenance.snapshotId).toBe('snapshot-before')
    expect(created.provenance.source).toBe('synthetic')
    expect(created.provenance.rehearsalId).toBe(REHEARSAL)
    expect(created.provenance.capturedAt).toBe(EARLIER)
    expect(created.provenance.formatVersion).toBe(MIGRATION_SNAPSHOT_FORMAT_VERSION)
    expect(created.provenance.profile.bound).toBe(DEFAULT_PROFILE.bound)
    expect(created.provenance.profile.domains).toEqual(DEFAULT_PROFILE.domains)
    expect(Object.isFrozen(created)).toBe(true)
    expect(Object.isFrozen(created.provenance)).toBe(true)
  })

  test('renders a Date capture clock as the canonical instant', () => {
    const created = createMigrationSnapshotBundle({
      capturedAt: new Date('2026-10-27T12:34:56.789Z'),
      document: doc({ snapshotId: 'snapshot-clock' }),
      profile: DEFAULT_PROFILE,
    })
    expect(created.provenance.capturedAt).toBe('2026-10-27T12:34:56.789Z')
  })

  test('refuses an invalid or non-canonical capture clock', () => {
    const base = {
      document: doc({ snapshotId: 'snapshot-clock' }),
      profile: DEFAULT_PROFILE,
    }
    expect(() =>
      createMigrationSnapshotBundle({ ...base, capturedAt: new Date('nonsense') })
    ).toThrow(/capturedAt must be a valid instant/)
    // Parseable but not Date#toISOString spelling: two spellings of one
    // instant must never compare as two times or as one.
    expect(() =>
      createMigrationSnapshotBundle({ ...base, capturedAt: '2026-10-27T00:00:00Z' })
    ).toThrow(/canonical ISO 8601 UTC instant/)
    expect(() =>
      createMigrationSnapshotBundle({ ...base, capturedAt: '2026-10-27T02:00:00+02:00' })
    ).toThrow(/canonical ISO 8601 UTC instant/)
  })

  test('refuses a document whose format predates the supported version', () => {
    expect(() =>
      createMigrationSnapshotBundle({
        capturedAt: EARLIER,
        document: {
          ...doc({ snapshotId: 'snapshot-old' }),
          identity: {
            ...doc({ snapshotId: 'snapshot-old' }).identity,
            formatVersion: MIGRATION_SNAPSHOT_FORMAT_VERSION - 1,
          },
        },
        profile: DEFAULT_PROFILE,
      })
    ).toThrow(/Snapshot format incompatible/)
  })
})

describe('requireMigrationSnapshotBundle', () => {
  test('round-trips a created bundle unchanged', () => {
    const created = bundle({ snapshotId: 'snapshot-round-trip' })
    const validated = requireMigrationSnapshotBundle(created)
    expect(validated).toEqual(created)
    expect(Object.isFrozen(validated)).toBe(true)
    expect(Object.isFrozen(validated.provenance)).toBe(true)
  })

  test('keeps the caller-owned document unchanged and unfrozen', () => {
    const parsed = JSON.parse(
      JSON.stringify(
        doc({ sections: { memberships: section([membership('user-1')]) }, snapshotId: 'parsed' })
      )
    ) as MigrationSnapshotDocument
    const created = createMigrationSnapshotBundle({
      capturedAt: EARLIER,
      document: parsed,
      profile: DEFAULT_PROFILE,
    })
    expect(created.document).toBe(parsed)
    expect(Object.isFrozen(created)).toBe(true)
    expect(Object.isFrozen(created.provenance)).toBe(true)
    expect(Object.isFrozen(parsed)).toBe(false)
    expect(Object.isFrozen(parsed.identity)).toBe(false)
    expect(Object.isFrozen(parsed.sections)).toBe(false)
    const memberships = parsed.sections.memberships!
    expect(Object.isFrozen(memberships)).toBe(false)
    expect(Object.isFrozen(memberships.records)).toBe(false)
    expect(Object.isFrozen(memberships.records[0])).toBe(false)
  })

  test('does not traverse or freeze an unknown oversized section', () => {
    const records = new Proxy(
      Array.from({ length: MIGRATION_SNAPSHOT_MAX_RECORDS_PER_SECTION + 1 }),
      {
        get(target, property, receiver) {
          if (property === Symbol.iterator) throw new Error('records iterated')
          return Reflect.get(target, property, receiver)
        },
      }
    )
    const unknown = { records, truncated: false }
    const parsed = {
      ...doc({ snapshotId: 'unknown' }),
      sections: { unknown },
    } as unknown as MigrationSnapshotDocument
    const created = createMigrationSnapshotBundle({
      capturedAt: EARLIER,
      document: parsed,
      profile: DEFAULT_PROFILE,
    })
    expect(created.document).toBe(parsed)
    expect(Object.isFrozen(unknown)).toBe(false)
    expect(Object.isFrozen(records)).toBe(false)
  })

  test('rejects a known oversized section before iterating its records', () => {
    const records = new Proxy(
      Array.from({ length: MIGRATION_SNAPSHOT_MAX_RECORDS_PER_SECTION + 1 }),
      {
        get(target, property, receiver) {
          if (property === Symbol.iterator) throw new Error('records iterated')
          return Reflect.get(target, property, receiver)
        },
      }
    )
    const before = bundle({
      snapshotId: 'before',
      sections: { memberships: { records, truncated: false } },
    })
    const after = bundle({ snapshotId: 'after' })
    expect(() => compareMigrationSnapshotBundles({ before, after })).toThrow(
      /Section bound violated/
    )
    expect(Object.isFrozen(records)).toBe(false)
  })

  test('refuses provenance that does not name the document it wraps', () => {
    const created = bundle({ snapshotId: 'snapshot-named' })
    for (const override of [
      { snapshotId: 'snapshot-other' },
      { source: 'elsewhere' },
      { rehearsalId: 'rehearsal-other' },
    ] as const) {
      expect(() =>
        requireMigrationSnapshotBundle({
          document: created.document,
          provenance: { ...created.provenance, ...override },
        })
      ).toThrow(/Snapshot provenance ambiguous: provenance/)
    }
  })

  test('refuses malformed bundles and provenance field by field', () => {
    expect(() => requireMigrationSnapshotBundle(null)).toThrow(/expected an object/)
    expect(() => requireMigrationSnapshotBundle('bundle')).toThrow(/expected an object/)
    expect(() => requireMigrationSnapshotBundle([])).toThrow(/expected an object/)
    const created = bundle({ snapshotId: 'snapshot-fields' })
    expect(() => requireMigrationSnapshotBundle({ provenance: created.provenance })).toThrow(
      /document must be an object/
    )
    expect(() =>
      requireMigrationSnapshotBundle({
        document: { identity: created.document.identity },
        provenance: created.provenance,
      })
    ).toThrow(/document.sections must be an object/)
    expect(() =>
      requireMigrationSnapshotBundle({
        document: { ...created.document, sections: [] },
        provenance: created.provenance,
      })
    ).toThrow(/document.sections must be an object/)
    expect(() =>
      requireMigrationSnapshotBundle({
        document: created.document,
        provenance: { ...created.provenance, formatVersion: 99 },
      })
    ).toThrow(/provenance malformed: formatVersion must be/)
    expect(() =>
      requireMigrationSnapshotBundle({
        document: created.document,
        provenance: { ...created.provenance, capturedAt: '2026-10-27T00:00:00Z' },
      })
    ).toThrow(/canonical ISO 8601 UTC instant/)
  })

  test('refuses a missing profile field instead of defaulting it', () => {
    const created = bundle({ snapshotId: 'snapshot-profile' })
    expect(() =>
      requireMigrationSnapshotBundle({
        document: created.document,
        provenance: {
          ...created.provenance,
          profile: { domains: [...created.provenance.profile.domains] },
        },
      })
    ).toThrow(/profile.bound and profile.domains are both required/)
    expect(() =>
      requireMigrationSnapshotBundle({
        document: created.document,
        provenance: {
          ...created.provenance,
          profile: { bound: created.provenance.profile.bound },
        },
      })
    ).toThrow(/profile.bound and profile.domains are both required/)
  })

  test('refuses blank, padded and oversized identity fields', () => {
    const created = bundle({ snapshotId: 'snapshot-identity' })
    for (const source of [
      '',
      ' padded',
      's'.repeat(MIGRATION_SNAPSHOT_MAX_IDENTIFIER_LENGTH + 1),
    ]) {
      expect(() =>
        requireMigrationSnapshotBundle({
          document: {
            ...created.document,
            identity: { ...created.document.identity, source },
          },
          provenance: created.provenance,
        })
      ).toThrow(MigrationSnapshotProvenanceError)
    }
  })
})

/** A before/after bundle pair with per-side override hooks for gate tests. */
function pair(
  input: {
    after?: { capturedAt?: string; profile?: MigrationSnapshotCaptureProfile; source?: string }
    before?: { capturedAt?: string; profile?: MigrationSnapshotCaptureProfile; source?: string }
  } = {}
) {
  return {
    after: bundle({
      capturedAt: input.after?.capturedAt ?? LATER,
      profile: input.after?.profile,
      snapshotId: 'snapshot-after',
      source: input.after?.source,
    }),
    before: bundle({
      capturedAt: input.before?.capturedAt ?? EARLIER,
      profile: input.before?.profile,
      snapshotId: 'snapshot-before',
      source: input.before?.source,
    }),
  }
}

/** A bundle re-wrapped with a poisoned profile naming an unknown domain. */
function withUnknownDomain(created: MigrationSnapshotBundle): MigrationSnapshotBundle {
  return {
    ...created,
    provenance: {
      ...created.provenance,
      profile: {
        bound: created.provenance.profile.bound,
        domains: [...created.provenance.profile.domains, 'not-a-family'],
      },
    },
  }
}

describe('requireComparableSnapshotProvenance', () => {
  test('accepts an ordered pair of distinct captures of one rehearsal', () => {
    const validated = requireComparableSnapshotProvenance(pair())
    expect(validated.before.provenance.snapshotId).toBe('snapshot-before')
    expect(validated.after.provenance.snapshotId).toBe('snapshot-after')
    expect(Object.isFrozen(validated.before)).toBe(true)
    expect(Object.isFrozen(validated.after)).toBe(true)
  })

  test('allows equal capture instants so a determinism check can compare them', () => {
    expect(() =>
      requireComparableSnapshotProvenance(pair({ after: { capturedAt: EARLIER } }))
    ).not.toThrow()
  })

  test('refuses a pair taken from two capture sources', () => {
    expect(() =>
      requireComparableSnapshotProvenance(
        pair({ after: { source: 'elsewhere' }, before: { source: 'synthetic' } })
      )
    ).toThrow(/mismatch on source/)
  })

  test('refuses a pair taken from two different rehearsals', () => {
    // Each side is individually valid — its provenance names its own
    // document — but the gate claims one rehearsal, so two rehearsals must
    // never pair up.
    const before = bundle({ rehearsalId: 'rehearsal-a', snapshotId: 'snapshot-before' })
    const after = bundle({
      capturedAt: LATER,
      rehearsalId: 'rehearsal-b',
      snapshotId: 'snapshot-after',
    })
    expect(() => requireComparableSnapshotProvenance({ after, before })).toThrow(
      /mismatch on rehearsalId/
    )
  })

  test('refuses a pair captured under different bounds or domain sets', () => {
    expect(() =>
      requireComparableSnapshotProvenance(
        pair({
          after: { profile: migrationSnapshotCaptureProfile({ bound: 5 }) },
          before: { profile: migrationSnapshotCaptureProfile({ bound: 6 }) },
        })
      )
    ).toThrow(/mismatch on profile.bound/)
    expect(() =>
      requireComparableSnapshotProvenance(
        pair({
          after: {
            profile: migrationSnapshotCaptureProfile({ requestedDomains: ['memberships'] }),
          },
          before: {
            profile: migrationSnapshotCaptureProfile({
              requestedDomains: ['memberships', 'workspaces'],
            }),
          },
        })
      )
    ).toThrow(/mismatch on profile.domains/)
  })

  test('does not treat a different written domain order as a different profile', () => {
    expect(() =>
      requireComparableSnapshotProvenance(
        pair({
          after: {
            profile: migrationSnapshotCaptureProfile({
              requestedDomains: ['memberships', 'workspaces'],
            }),
          },
          before: {
            profile: migrationSnapshotCaptureProfile({
              requestedDomains: ['workspaces', 'memberships'],
            }),
          },
        })
      )
    ).not.toThrow()
  })

  test('refuses an out-of-order capture clock', () => {
    expect(() =>
      requireComparableSnapshotProvenance(
        pair({ after: { capturedAt: EARLIER }, before: { capturedAt: LATER } })
      )
    ).toThrow(/after capture must not precede the before capture/)
  })

  test('orders ISO extended years by instant, not by string', () => {
    // `+010000-…` is a canonical Date#toISOString spelling (year 10000), but
    // as a string it sorts BEFORE `9999-…`. String order would refuse the
    // chronologically ordered pair and accept the reversed one.
    const year10000 = '+010000-01-01T00:00:00.000Z'
    const year9999 = '9999-12-31T23:59:59.999Z'
    expect(() =>
      requireComparableSnapshotProvenance(
        pair({ after: { capturedAt: year10000 }, before: { capturedAt: year9999 } })
      )
    ).not.toThrow()
    expect(() =>
      requireComparableSnapshotProvenance(
        pair({ after: { capturedAt: year9999 }, before: { capturedAt: year10000 } })
      )
    ).toThrow(/after capture must not precede the before capture/)
  })

  test('orders negative ISO years by instant, not by string', () => {
    // `-000001-…` (year -1) is canonical too, and as a string it sorts AFTER
    // `+010000-…` while chronologically it is before it. String order would
    // refuse the chronologically ordered pair and accept the reversed one.
    const yearNegativeOne = '-000001-06-01T00:00:00.000Z'
    const year10000 = '+010000-01-01T00:00:00.000Z'
    expect(() =>
      requireComparableSnapshotProvenance(
        pair({ after: { capturedAt: year10000 }, before: { capturedAt: yearNegativeOne } })
      )
    ).not.toThrow()
    expect(() =>
      requireComparableSnapshotProvenance(
        pair({ after: { capturedAt: yearNegativeOne }, before: { capturedAt: year10000 } })
      )
    ).toThrow(/after capture must not precede the before capture/)
  })

  test('refuses an identity that is not two distinct captures', () => {
    // Two separately built, individually valid bundles that carry the same
    // snapshotId: naming one capture twice can never describe a rehearsal pair.
    const before = bundle({ capturedAt: EARLIER, snapshotId: 'snapshot-twin' })
    const after = bundle({ capturedAt: LATER, snapshotId: 'snapshot-twin' })
    expect(() => requireComparableSnapshotProvenance({ after, before })).toThrow(
      /two distinct captures/
    )
  })

  test('extends the identity error family so existing handling catches a refusal', () => {
    const refusal = new MigrationSnapshotProvenanceError('refused')
    expect(refusal).toBeInstanceOf(MigrationSnapshotIdentityError)
    expect(refusal.name).toBe('MigrationSnapshotProvenanceError')
  })
})

describe('compareMigrationSnapshotBundles', () => {
  test('returns the comparator verdict plus the provenance of both sides', () => {
    const before = bundle({
      sections: { memberships: section([membership('user-1'), membership('user-2')]) },
      snapshotId: 'snapshot-before',
    })
    const after = bundle({
      capturedAt: LATER,
      sections: { memberships: section([membership('user-2'), membership('user-3')]) },
      snapshotId: 'snapshot-after',
    })
    const result = compareMigrationSnapshotBundles({ after, before })
    expect(result.comparison.verdict).toBe('divergent')
    expect(result.comparison.counts.byClass.missing_record).toBe(1)
    expect(result.comparison.counts.byClass.widened_access).toBe(1)
    const missing = result.comparison.findings.filter(
      (finding) => finding.findingClass === 'missing_record'
    )
    expect(missing).toHaveLength(1)
    expect(missing[0]?.family).toBe('memberships')
    expect(missing[0]?.stableId).toContain('user-1')
    expect(result.provenance.before).toEqual(before.provenance)
    expect(result.provenance.after).toEqual(after.provenance)
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.provenance)).toBe(true)
  })

  test('reports two complete equal captures as identical with no findings', () => {
    const allSections = Object.fromEntries(
      migrationSnapshotFamilies.map((family) => [family, section([])])
    ) as MigrationSnapshotSections
    const before = bundle({ sections: allSections, snapshotId: 'snapshot-before' })
    const after = bundle({
      capturedAt: LATER,
      sections: allSections,
      snapshotId: 'snapshot-after',
    })
    const result = compareMigrationSnapshotBundles({ after, before })
    expect(result.comparison.verdict).toBe('identical')
    expect(result.comparison.findings).toHaveLength(0)
  })

  test('refuses an unknown requested domain instead of reporting a false identical', () => {
    // The exact hazard: two complete, equal captures whose provenance also
    // names an unknown requested domain. The capture would record that
    // domain `unknown` and drop its status, and the comparator only iterates
    // the known families, so comparing them would report `identical` while
    // the unknown domain's incompleteness stays invisible. The gate refuses
    // the pair instead — and the honest pair of the same documents really is
    // `identical`, so nothing but the refusal stands between them.
    const allSections = Object.fromEntries(
      migrationSnapshotFamilies.map((family) => [family, section([])])
    ) as MigrationSnapshotSections
    const before = bundle({ sections: allSections, snapshotId: 'snapshot-before' })
    const after = bundle({
      capturedAt: LATER,
      sections: allSections,
      snapshotId: 'snapshot-after',
    })
    expect(compareMigrationSnapshotBundles({ after, before }).comparison.verdict).toBe('identical')
    expect(() =>
      compareMigrationSnapshotBundles({
        after: withUnknownDomain(after),
        before: withUnknownDomain(before),
      })
    ).toThrow(/domain not-a-family is not a capture-supported family/)
  })

  test('gives distinct records distinct finding ids so none can deduplicate away', () => {
    const before = bundle({
      sections: { memberships: section([membership('user-1'), membership('user-2')]) },
      snapshotId: 'snapshot-before',
    })
    const after = bundle({
      capturedAt: LATER,
      sections: { memberships: section([]) },
      snapshotId: 'snapshot-after',
    })
    const result = compareMigrationSnapshotBundles({ after, before })
    const missing = result.comparison.findings.filter(
      (finding) => finding.findingClass === 'missing_record'
    )
    expect(missing).toHaveLength(2)
    expect(new Set(missing.map((finding) => finding.id)).size).toBe(2)
  })

  test('is deterministic across repeated comparisons of one pair', () => {
    const before = bundle({
      sections: { memberships: section([membership('user-1')]) },
      snapshotId: 'snapshot-before',
    })
    const after = bundle({
      capturedAt: LATER,
      sections: { memberships: section([membership('user-2')]) },
      snapshotId: 'snapshot-after',
    })
    const first = compareMigrationSnapshotBundles({ after, before })
    const second = compareMigrationSnapshotBundles({ after, before })
    expect(second.comparison.findings).toEqual(first.comparison.findings)
    expect(second.comparison.verdict).toBe(first.comparison.verdict)
  })

  test('refuses a mismatched pair before any finding is produced', () => {
    expect(() =>
      compareMigrationSnapshotBundles({
        after: bundle({ capturedAt: LATER, snapshotId: 'snapshot-after', source: 'elsewhere' }),
        before: bundle({ snapshotId: 'snapshot-before', source: 'synthetic' }),
      })
    ).toThrow(MigrationSnapshotProvenanceError)
    expect(() =>
      compareMigrationSnapshotBundles({
        after: bundle({
          capturedAt: LATER,
          profile: migrationSnapshotCaptureProfile({ bound: 5 }),
          snapshotId: 'snapshot-after',
        }),
        before: bundle({
          profile: migrationSnapshotCaptureProfile({ bound: 6 }),
          snapshotId: 'snapshot-before',
        }),
      })
    ).toThrow(/mismatch on profile.bound/)
    expect(() =>
      compareMigrationSnapshotBundles({
        after: bundle({ snapshotId: 'snapshot-same', capturedAt: LATER }),
        before: bundle({ snapshotId: 'snapshot-same', capturedAt: EARLIER }),
      })
    ).toThrow(/two distinct captures/)
  })
})
