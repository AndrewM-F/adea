// Provenance-preserving snapshot bundles for migration rehearsal (M18.01, #1219).
//
// The capture module produces one frozen document and the comparator consumes
// two of them, but neither records WHERE a document came from, UNDER WHICH
// CAPTURE PROFILE it was taken, or WHEN. Without that, a before/after pair
// could silently mix two sources, two capture profiles, or an out-of-order
// pair and still produce a plausible diff. This module wraps a document with
// explicit source/profile/time provenance and gates every comparison on it:
//
// - MISMATCHED SOURCE — different capture sources are a typed error, never a
//   diff across deployments.
// - MISMATCHED PROFILE — a different per-family bound or a different domain
//   set is a typed error: a bounded partial capture and a full capture are not
//   comparable inputs, so the gate refuses before any finding is produced. A
//   requested domain outside the capture-supported family set is refused
//   outright: the capture records such a domain `unknown` and drops its
//   status, while the comparator only iterates the known families, so an
//   accepted unknown domain could let an incomplete capture read `identical`.
// - MISMATCHED REHEARSAL — two captures of different rehearsals are a typed
//   error: the pair must describe one rehearsal before it can describe a
//   before/after of it.
// - MISMATCHED TIME — the after capture must not precede the before capture.
//   Equal instants are allowed so a repeat-capture determinism check can
//   compare two captures taken at the same instant; only an out-of-order pair
//   fails. Instants are compared as parsed instants, never as strings:
//   ISO 8601 extended years (`+010000-…`, `-000001-…`) are canonical
//   `Date#toISOString` spellings whose lexicographic order is not their
//   chronological order.
// - AMBIGUOUS IDENTITY — provenance that does not name the document it wraps,
//   or the same `snapshotId` on both sides, is a typed error: the pair must be
//   two distinct captures of one rehearsal.
//
// Everything here is pure: no database, no wall clock, no file I/O. A bundle
// comparison returns the comparator's deterministic findings plus the
// provenance of both sides, so a report cites exactly which source, profile
// and capture times it describes. The finding ids the comparator produces are
// built from its collision-safe tuple encoding, so distinct identities can
// never deduplicate into one finding.
//
// Scope honesty: a bundle is comparison INPUT, not migration evidence. This
// module cannot capture, migrate, cut over or roll back anything, and it does
// not prove that a live source was captured completely — live-source capture
// stays unverified until an operator runs the capture path against a reviewed
// source; the proofs in this repository use synthetic documents only.

import type { MigrationSnapshotComparison, MigrationSnapshotDocument } from '@adea-ai/types'
import {
  MIGRATION_SNAPSHOT_FORMAT_VERSION,
  MIGRATION_SNAPSHOT_MAX_ARRAY_WIDTH,
  MIGRATION_SNAPSHOT_MAX_IDENTIFIER_LENGTH,
  MIGRATION_SNAPSHOT_MAX_RECORDS_PER_SECTION,
} from '@adea-ai/types'

import { MIGRATION_SNAPSHOT_CAPTURE_SUPPORTED_FAMILIES } from './migration-snapshot-capture'
import {
  compareMigrationSnapshots,
  MigrationSnapshotIdentityError,
} from './migration-snapshot-comparator'

/**
 * A capture profile: the bound and the domain set the capture ran with. Two
 * snapshots are comparable only when both were captured under the same
 * profile, so the profile travels with the provenance and is compared before
 * any record is.
 */
export type MigrationSnapshotCaptureProfile = Readonly<{
  /** The per-family record bound the capture applied. */
  bound: number
  /** The requested domain names, deduplicated and code-unit sorted. */
  domains: readonly string[]
}>

/**
 * The domains a profile may name: the capture-supported family set, built
 * once from the capture module's declared support list so the two can never
 * drift apart.
 */
const SUPPORTED_DOMAINS: ReadonlySet<string> = new Set(
  MIGRATION_SNAPSHOT_CAPTURE_SUPPORTED_FAMILIES
)

/** Explicit source/profile/time provenance for one captured document. */
export type MigrationSnapshotProvenance = Readonly<{
  /** The capture clock, as a canonical ISO 8601 UTC instant. */
  capturedAt: string
  formatVersion: number
  profile: MigrationSnapshotCaptureProfile
  rehearsalId: string
  snapshotId: string
  source: string
}>

/**
 * One snapshot document wrapped with the provenance of its capture. The
 * wrapper and provenance are frozen. The document remains caller-owned and
 * must be treated as readonly; bundling neither copies nor mutates it. Callers
 * must not mutate a document while it is being validated or compared.
 */
export type MigrationSnapshotBundle = Readonly<{
  document: MigrationSnapshotDocument
  provenance: MigrationSnapshotProvenance
}>

/**
 * Provenance fails closed: the pair cannot be compared. Extends
 * `MigrationSnapshotIdentityError` so existing identity handling also
 * catches a provenance refusal.
 */
export class MigrationSnapshotProvenanceError extends MigrationSnapshotIdentityError {
  constructor(message: string) {
    super(message)
    this.name = 'MigrationSnapshotProvenanceError'
  }
}

/** The complete, provenance-preserving result of one bundle comparison. */
export type MigrationSnapshotBundleComparison = Readonly<{
  comparison: MigrationSnapshotComparison
  provenance: Readonly<{
    after: MigrationSnapshotProvenance
    before: MigrationSnapshotProvenance
  }>
}>

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireNonBlank(label: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new MigrationSnapshotProvenanceError(
      `Snapshot provenance malformed: ${label} must be a non-empty string`
    )
  }
  if (value.length > MIGRATION_SNAPSHOT_MAX_IDENTIFIER_LENGTH || value.trim() !== value) {
    throw new MigrationSnapshotProvenanceError(
      `Snapshot provenance out of bounds: ${label} must be at most ${MIGRATION_SNAPSHOT_MAX_IDENTIFIER_LENGTH} characters with no surrounding whitespace`
    )
  }
  return value
}

/**
 * A capture instant: canonical ISO 8601 UTC, exactly as `Date#toISOString`
 * writes it. A non-canonical but parseable instant (`2026-01-01T00:00:00Z`,
 * an offset form) is refused rather than normalized, because two spellings of
 * one instant must never compare as two different times — or as one.
 */
function requireCanonicalInstant(label: string, value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new MigrationSnapshotProvenanceError(
      `Snapshot provenance malformed: ${label} must be an ISO 8601 UTC instant`
    )
  }
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) {
    throw new MigrationSnapshotProvenanceError(
      `Snapshot provenance malformed: ${label} must be a canonical ISO 8601 UTC instant (Date#toISOString form)`
    )
  }
  return value
}

/**
 * Validate and canonicalize a capture profile. A domain named twice is
 * refused rather than collapsed: a profile that names one domain twice is
 * ambiguous input, and the fail-closed rule here is to refuse ambiguity
 * instead of repairing it. A domain outside the capture-supported family set
 * is refused outright: the capture records such a domain `unknown` and drops
 * its status, while the comparator only iterates the known families, so an
 * accepted unknown domain could let an incomplete capture read `identical`.
 * The validated list is code-unit sorted so two logically equal profiles
 * compare equal regardless of the order they were written in.
 */
export function migrationSnapshotCaptureProfile(
  input?: Readonly<{ bound?: number; requestedDomains?: readonly string[] }>
): MigrationSnapshotCaptureProfile {
  const bound = input?.bound ?? MIGRATION_SNAPSHOT_MAX_RECORDS_PER_SECTION
  if (
    !Number.isSafeInteger(bound) ||
    bound < 1 ||
    bound > MIGRATION_SNAPSHOT_MAX_RECORDS_PER_SECTION
  ) {
    throw new MigrationSnapshotProvenanceError(
      `Snapshot profile malformed: bound must be a safe integer between 1 and ${MIGRATION_SNAPSHOT_MAX_RECORDS_PER_SECTION}`
    )
  }
  const requested = input?.requestedDomains ?? [...MIGRATION_SNAPSHOT_CAPTURE_SUPPORTED_FAMILIES]
  if (!Array.isArray(requested)) {
    throw new MigrationSnapshotProvenanceError('Snapshot profile malformed: domains must be a list')
  }
  if (requested.length > MIGRATION_SNAPSHOT_MAX_ARRAY_WIDTH) {
    throw new MigrationSnapshotProvenanceError(
      `Snapshot profile out of bounds: at most ${MIGRATION_SNAPSHOT_MAX_ARRAY_WIDTH} domains may be named`
    )
  }
  const seen = new Set<string>()
  for (const domain of requested) {
    if (typeof domain !== 'string' || domain.length === 0) {
      throw new MigrationSnapshotProvenanceError(
        'Snapshot profile malformed: every domain must be a non-empty string'
      )
    }
    if (domain.length > MIGRATION_SNAPSHOT_MAX_IDENTIFIER_LENGTH || domain.trim() !== domain) {
      throw new MigrationSnapshotProvenanceError(
        `Snapshot profile out of bounds: domain names must be at most ${MIGRATION_SNAPSHOT_MAX_IDENTIFIER_LENGTH} characters with no surrounding whitespace`
      )
    }
    if (!SUPPORTED_DOMAINS.has(domain)) {
      throw new MigrationSnapshotProvenanceError(
        `Snapshot profile malformed: domain ${domain} is not a capture-supported family; unknown domains are refused so an incomplete capture can never compare identical`
      )
    }
    if (seen.has(domain)) {
      throw new MigrationSnapshotProvenanceError(
        `Snapshot profile ambiguous: domain ${domain} is named more than once`
      )
    }
    seen.add(domain)
  }
  return Object.freeze({
    bound,
    domains: Object.freeze([...seen].toSorted()),
  })
}

function requireProfile(value: unknown): MigrationSnapshotCaptureProfile {
  if (!isPlainObject(value)) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot provenance malformed: profile must be an object'
    )
  }
  // Both fields are required on parsed provenance: a missing bound or a
  // missing domain list must not default to the capture default — that would
  // silently repair two different profiles into one comparable pair.
  if (value.bound === undefined || !Array.isArray(value.domains)) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot provenance malformed: profile.bound and profile.domains are both required'
    )
  }
  return migrationSnapshotCaptureProfile({
    bound: value.bound as number,
    requestedDomains: value.domains,
  })
}

function requireIdentityField(label: string, value: unknown): string {
  return requireNonBlank(label, value)
}

/**
 * Validate a document's identity: one well-formed capture, named exactly.
 * Record sections are the comparator's concern — it bounds and quarantines
 * them — so this checks only the identity the provenance must agree with.
 */
function requireDocumentIdentity(document: unknown): MigrationSnapshotDocument['identity'] {
  if (!isPlainObject(document)) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot bundle malformed: document must be an object'
    )
  }
  const identity = document.identity
  if (!isPlainObject(identity)) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot bundle malformed: document.identity is required'
    )
  }
  if (!isPlainObject(document.sections)) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot bundle malformed: document.sections must be an object'
    )
  }
  const formatVersion = identity.formatVersion
  if (formatVersion !== MIGRATION_SNAPSHOT_FORMAT_VERSION) {
    throw new MigrationSnapshotProvenanceError(
      `Snapshot format incompatible: bundle carries format version ${String(formatVersion)}, this tool supports ${MIGRATION_SNAPSHOT_FORMAT_VERSION}`
    )
  }
  return {
    formatVersion: MIGRATION_SNAPSHOT_FORMAT_VERSION,
    rehearsalId: requireIdentityField('document.identity.rehearsalId', identity.rehearsalId),
    snapshotId: requireIdentityField('document.identity.snapshotId', identity.snapshotId),
    source: requireIdentityField('document.identity.source', identity.source),
  }
}

/**
 * Validate a bundle value and return a frozen wrapper and provenance. The
 * caller-owned document is not traversed or frozen by this provenance gate;
 * callers must keep it unchanged during validation and comparison.
 * Provenance must name the document it wraps, or validation fails.
 */
export function requireMigrationSnapshotBundle(value: unknown): MigrationSnapshotBundle {
  if (!isPlainObject(value)) {
    throw new MigrationSnapshotProvenanceError('Snapshot bundle malformed: expected an object')
  }
  const document = value.document as MigrationSnapshotDocument
  const identity = requireDocumentIdentity(value.document)
  const provenance = value.provenance
  if (!isPlainObject(provenance)) {
    throw new MigrationSnapshotProvenanceError('Snapshot bundle malformed: provenance is required')
  }
  const profile = requireProfile(provenance.profile)
  const capturedAt = requireCanonicalInstant('provenance.capturedAt', provenance.capturedAt)
  const formatVersion = provenance.formatVersion
  if (formatVersion !== MIGRATION_SNAPSHOT_FORMAT_VERSION) {
    throw new MigrationSnapshotProvenanceError(
      `Snapshot provenance malformed: formatVersion must be ${MIGRATION_SNAPSHOT_FORMAT_VERSION}`
    )
  }
  const snapshotId = requireIdentityField('provenance.snapshotId', provenance.snapshotId)
  const source = requireIdentityField('provenance.source', provenance.source)
  const rehearsalId = requireIdentityField('provenance.rehearsalId', provenance.rehearsalId)
  if (
    snapshotId !== identity.snapshotId ||
    source !== identity.source ||
    rehearsalId !== identity.rehearsalId
  ) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot provenance ambiguous: provenance.snapshotId, provenance.source and provenance.rehearsalId must equal the identity of the document they wrap'
    )
  }
  return Object.freeze({
    document,
    provenance: Object.freeze({
      capturedAt,
      formatVersion: MIGRATION_SNAPSHOT_FORMAT_VERSION,
      profile,
      rehearsalId,
      snapshotId,
      source,
    }),
  })
}

/**
 * Build a bundle from a captured document plus the capture's explicit
 * provenance. `capturedAt` is supplied by the caller — never read from the
 * wall clock here — so a bundle is a pure function of its inputs.
 */
export function createMigrationSnapshotBundle(
  input: Readonly<{
    capturedAt: Date | string
    document: MigrationSnapshotDocument
    profile: MigrationSnapshotCaptureProfile
  }>
): MigrationSnapshotBundle {
  if (input.capturedAt instanceof Date && Number.isNaN(input.capturedAt.getTime())) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot provenance malformed: capturedAt must be a valid instant'
    )
  }
  const capturedAt =
    input.capturedAt instanceof Date ? input.capturedAt.toISOString() : input.capturedAt
  const identity = requireDocumentIdentity(input.document)
  return requireMigrationSnapshotBundle({
    document: input.document,
    provenance: {
      capturedAt,
      formatVersion: MIGRATION_SNAPSHOT_FORMAT_VERSION,
      profile: input.profile,
      rehearsalId: identity.rehearsalId,
      snapshotId: identity.snapshotId,
      source: identity.source,
    },
  })
}

function requireProfileMatch(
  before: MigrationSnapshotCaptureProfile,
  after: MigrationSnapshotCaptureProfile
): void {
  if (before.bound !== after.bound) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot provenance mismatch on profile.bound: the before and after snapshots must be captured under the same per-family bound'
    )
  }
  if (
    before.domains.length !== after.domains.length ||
    before.domains.some((domain, index) => domain !== after.domains[index])
  ) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot provenance mismatch on profile.domains: the before and after snapshots must be captured over the same domain set'
    )
  }
}

/**
 * Fail-closed provenance gate for one before/after pair. Throws
 * `MigrationSnapshotProvenanceError` on a malformed bundle, a mismatched
 * source, a mismatched rehearsal, a mismatched capture profile, an
 * out-of-order capture clock, or an identity that does not name two distinct
 * captures — a refusal is an input error, never a diff.
 */
export function requireComparableSnapshotProvenance(
  input: Readonly<{ after: unknown; before: unknown }>
): Readonly<{ after: MigrationSnapshotBundle; before: MigrationSnapshotBundle }> {
  const before = requireMigrationSnapshotBundle(input.before)
  const after = requireMigrationSnapshotBundle(input.after)
  if (before.provenance.source !== after.provenance.source) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot provenance mismatch on source: the before and after snapshots must describe the same capture source'
    )
  }
  if (before.provenance.rehearsalId !== after.provenance.rehearsalId) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot provenance mismatch on rehearsalId: the before and after snapshots must be captures of the same rehearsal'
    )
  }
  requireProfileMatch(before.provenance.profile, after.provenance.profile)
  // Parsed instants, never string order: ISO 8601 extended years
  // (`+010000-…`, `-000001-…`) are canonical `Date#toISOString` spellings,
  // and their lexicographic order is not their chronological order —
  // `'+010000-…' < '9999-…'` as strings while year 10000 is after year 9999,
  // and `'-000001-…' > '+010000-…'` as strings while year -1 is before
  // year 10000. Both sides already passed the canonical-instant check, so
  // both parse to finite epochs here.
  if (Date.parse(after.provenance.capturedAt) < Date.parse(before.provenance.capturedAt)) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot provenance mismatch on capturedAt: the after capture must not precede the before capture'
    )
  }
  if (before.provenance.snapshotId === after.provenance.snapshotId) {
    throw new MigrationSnapshotProvenanceError(
      'Snapshot provenance ambiguous: the before and after snapshots must be two distinct captures (both sides carry the same snapshotId)'
    )
  }
  return { after, before }
}

/**
 * Compare two provenance-gated bundles. The provenance gate runs first, so a
 * refused pair never produces findings; the surviving comparison is the
 * comparator's deterministic result, returned together with both sides'
 * source/profile/time provenance so the report cites exactly what it
 * compared.
 */
export function compareMigrationSnapshotBundles(
  input: Readonly<{ after: MigrationSnapshotBundle; before: MigrationSnapshotBundle }>
): MigrationSnapshotBundleComparison {
  const pair = requireComparableSnapshotProvenance({ after: input.after, before: input.before })
  const comparison = compareMigrationSnapshots({
    after: pair.after.document,
    before: pair.before.document,
  })
  return Object.freeze({
    comparison,
    provenance: Object.freeze({
      after: pair.after.provenance,
      before: pair.before.provenance,
    }),
  })
}
