/**
 * Railway acceptance inventory for #1564. Source discovery reports its exact
 * coverage and unreadable paths. Dated operational receipts and remaining
 * deployment, email and observation proofs stay separate from this scan.
 * This module performs no infrastructure, credential or permission changes.
 */
import { Effect } from 'effect'
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative } from 'node:path'
import { hostSync, runHostSync } from './host-effect.ts'

const REPOSITORY_ROOT = join(import.meta.dirname, '../..')

/**
 * The source roots the approved scope covers.
 *
 * The scan reads the whole tree of every root, so the coverage is explicit
 * rather than implied: the web and desktop application sources, and the
 * workspace packages, including the auth configuration and database adapters.
 */
export const SOURCE_SCAN_ROOTS = ['apps', 'packages'] as const

/** The source file extensions the scan reads. */
export const SOURCE_SCAN_EXTENSIONS = ['.ts', '.tsx'] as const

/** The directory names the scan never descends into. */
const SOURCE_SCAN_SKIPPED_DIRECTORIES: readonly string[] = ['node_modules', 'dist']

/** A directory entry, as the scan sees it. */
export type SourceScanEntry = { name: string; isDirectory: boolean }

/** The file system the scan reads. It is injected so a regression can drive unreadable input. */
export type SourceScanReader = {
  readDirectory: (path: string) => SourceScanEntry[]
  readFile: (path: string) => string
}

/** How a scan is rooted and what it reads. */
export type SourceScanOptions = {
  root?: string
  reader?: SourceScanReader
  roots?: readonly string[]
  extensions?: readonly string[]
}

/** What a scan found, and what it could not read. */
export type SourceScan = { files: string[]; unreadable: string[] }

/** What a scanner reports: its hits, and every path it could not read. */
export type SourceScanResult = { hits: string[]; unreadable: string[] }

function defaultSourceReader(): SourceScanReader {
  return {
    readDirectory: (path) =>
      readdirSync(path, { withFileTypes: true }).map((entry) => ({
        name: entry.name,
        isDirectory: entry.isDirectory(),
      })),
    readFile: (path) => readFileSync(path, 'utf8'),
  }
}

/** The issue scopes coordinated by the acceptance inventory. */
export const CHILD_SCOPES = [
  { issue: '#1560', subject: 'source identity and adapter qualification', pullRequest: 1559 },
  { issue: '#1561', subject: 'effective bindings and fresh-account acceptance', pullRequest: 1515 },
  { issue: '#1562', subject: 'authority freshness and resource safeguards', pullRequest: 1515 },
] as const

/** Reviewed source snapshots; these are audit references, not live deployment identities. */
export const RELATED_PULL_REQUESTS = [
  {
    number: 1515,
    head: '77b25d89cb72b53143bd7a9a1ea06e7dc27e24a3',
    subject: 'production database and account auth',
  },
  {
    number: 1525,
    head: 'f37411f4d0aed067c66a37b40d1d30af9bd85a37',
    subject: 'auth transport-loss classification',
  },
  {
    number: 1559,
    head: 'd4ce1fcdefb30aa836347225100fa6bdbc7ba483',
    subject: 'production source qualification',
  },
] as const

/** Remaining proofs; approved infrastructure changes are recorded in the dated receipts. */
export const REMAINING_ACCEPTANCE = [
  {
    gate: 'effective Worker bindings and fresh web/desktop login, PKCE, origin/CSRF and revocation',
    state: 'pending-deployment',
  },
  { gate: 'account verification and password-reset delivery', state: 'pending-email-setup' },
  {
    gate: 'protected Control Plane promotion and private database readiness',
    state: 'pending-deployment',
  },
  {
    gate: 'one-week production cost observation after verified cutover',
    state: 'pending-observation',
  },
] as const

/**
 * Markers that would mean a legacy import, a dual write or an old-data
 * reconciliation had been introduced. The migration must not carry any of
 * them.
 */
export const FORBIDDEN_MIGRATION_MARKERS = [
  'dualWrite',
  'dual_write',
  'legacyAccountImport',
  'legacy_account_import',
  'legacySessionImport',
  'reconcileOldAccounts',
  'oldDataReconciliation',
] as const

/** A fresh, sorted copy of `values`. */
function sorted(values: readonly string[]): string[] {
  // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target; the copy is fresh
  return [...values].sort()
}

/**
 * The source files of the approved scope, and every path that could not be read.
 *
 * A root or subtree that cannot be read is **reported**, never treated as an
 * empty tree: an unreadable subtree would otherwise read as "nothing found
 * here", and a scan that could not see a file must not claim the file is
 * clean.
 */
export const scanSourceTreeEffect = (options: SourceScanOptions = {}) =>
  Effect.gen(function* () {
    const root = options.root ?? REPOSITORY_ROOT
    const reader = options.reader ?? defaultSourceReader()
    const roots = options.roots ?? SOURCE_SCAN_ROOTS
    const extensions = options.extensions ?? SOURCE_SCAN_EXTENSIONS
    const files: string[] = []
    const unreadable: string[] = []
    const pending = roots.map((directory) => join(root, directory))
    // Depth-first, in the order the directories list their entries, as a recursive walk would.
    while (pending.length > 0) {
      const current = pending.shift()!
      const entries = yield* hostSync(() => reader.readDirectory(current)).pipe(
        Effect.orElseSucceed(() => null)
      )
      if (entries === null) {
        unreadable.push(relative(root, current))
        continue
      }
      const subdirectories: string[] = []
      for (const entry of entries) {
        if (SOURCE_SCAN_SKIPPED_DIRECTORIES.includes(entry.name) || entry.name.startsWith('.'))
          continue
        const path = join(current, entry.name)
        if (entry.isDirectory) subdirectories.push(path)
        else if (extensions.some((extension) => entry.name.endsWith(extension))) files.push(path)
      }
      pending.unshift(...subdirectories)
    }
    return { files: sorted(files), unreadable: sorted(unreadable) } satisfies SourceScan
  })

/**
 * The source files of the approved scope, and every path that could not be read.
 *
 * A root or subtree that cannot be read is **reported**, never treated as an
 * empty tree.
 */
export function scanSourceTree(options: SourceScanOptions = {}): SourceScan {
  return runHostSync(scanSourceTreeEffect(options))
}

/** One scanned file's text, or undefined with its path recorded as unreadable. */
const readScannedFile = (
  file: string,
  root: string,
  reader: SourceScanReader,
  unreadable: string[]
) =>
  hostSync(() => reader.readFile(file)).pipe(
    Effect.orElseSucceed(() => {
      unreadable.push(relative(root, file))
      return undefined
    })
  )

/** Lexical database/auth binding references in the explicitly reported source scope. */
export const inventoryDatabaseDependenciesEffect = (options: SourceScanOptions = {}) =>
  Effect.gen(function* () {
    const root = options.root ?? REPOSITORY_ROOT
    const reader = options.reader ?? defaultSourceReader()
    const scan = yield* scanSourceTreeEffect({ ...options, reader })
    const unreadable = [...scan.unreadable]
    const hits: string[] = []
    for (const file of scan.files) {
      const source = yield* readScannedFile(file, root, reader, unreadable)
      if (source === undefined) continue
      if (/DATABASE_URL|HYPERDRIVE|@adea-ai\/(?:auth|db)|better-auth/.test(source))
        hits.push(relative(root, file))
    }
    return { hits: sorted(hits), unreadable: sorted(unreadable) } satisfies SourceScanResult
  })

/** Lexical database/auth binding references in the explicitly reported source scope. */
export function inventoryDatabaseDependencies(options: SourceScanOptions = {}): SourceScanResult {
  return runHostSync(inventoryDatabaseDependenciesEffect(options))
}

/** The forbidden legacy-import, dual-write and reconciliation markers found. */
export const scanForbiddenMigrationMarkersEffect = (options: SourceScanOptions = {}) =>
  Effect.gen(function* () {
    const root = options.root ?? REPOSITORY_ROOT
    const reader = options.reader ?? defaultSourceReader()
    const scan = yield* scanSourceTreeEffect({ ...options, reader })
    const unreadable = [...scan.unreadable]
    const hits: string[] = []
    for (const file of scan.files) {
      // A test may legitimately name a forbidden marker to assert its absence;
      // the migration itself must not carry one.
      if (file.includes('.test.')) continue
      const source = yield* readScannedFile(file, root, reader, unreadable)
      if (source === undefined) continue
      for (const marker of FORBIDDEN_MIGRATION_MARKERS) {
        if (source.includes(marker)) hits.push(`${relative(root, file)}: ${marker}`)
      }
    }
    return { hits: sorted(hits), unreadable: sorted(unreadable) } satisfies SourceScanResult
  })

/** The forbidden legacy-import, dual-write and reconciliation markers found. */
export function scanForbiddenMigrationMarkers(options: SourceScanOptions = {}): SourceScanResult {
  return runHostSync(scanForbiddenMigrationMarkersEffect(options))
}

/** Source proof and dated live readback are separate inputs to authority freshness. */
export const FRESHNESS_QUALIFICATION = {
  scope: '#1562',
  sourceProof: 'scripts/build/cache/cache-database-isolation.test.ts',
  liveReceipt: 'docs/evidence/railway-production-readiness.md',
  rule: 'authentication-session-permission-query-caching-disabled',
} as const

/** What a scan actually covered. */
export type SourceScanCoverage = {
  roots: string[]
  extensions: string[]
  skippedDirectories: string[]
  skippedHiddenEntries: boolean
  readsWorkingTree: boolean
  testFilesInDependencyInventory: boolean
  testFilesInMarkerScan: boolean
  narrowed: boolean
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * The source scope a scan actually covered.
 *
 * The coverage is **derived from the scan that ran**, not from the approved
 * scope: a scan that was narrowed to one root reports that root, so a coverage
 * record can never describe a wider scope than the scan that produced it. The
 * skipping is part of the coverage too - the named directories and the hidden
 * entries are not read - so a reader knows what the scan did not see.
 */
export function sourceScanCoverage(options: SourceScanOptions = {}): SourceScanCoverage {
  const roots = [...(options.roots ?? SOURCE_SCAN_ROOTS)]
  const extensions = [...(options.extensions ?? SOURCE_SCAN_EXTENSIONS)]
  return {
    roots,
    extensions,
    skippedDirectories: [...SOURCE_SCAN_SKIPPED_DIRECTORIES],
    // A hidden entry, and everything under it, is never read.
    skippedHiddenEntries: true,
    // The scan reads the working tree and does not consult git, so a generated
    // declaration that names a database binding is listed as well.
    readsWorkingTree: true,
    testFilesInDependencyInventory: true,
    testFilesInMarkerScan: false,
    narrowed: !sameList(roots, SOURCE_SCAN_ROOTS) || !sameList(extensions, SOURCE_SCAN_EXTENSIONS),
  }
}

/** Thrown when an acceptance record would be built from a narrowed scan. */
export class SourceScanScopeError extends Error {
  constructor(readonly coverage: SourceScanCoverage) {
    super(
      `the acceptance record requires the approved source scope (roots: ${SOURCE_SCAN_ROOTS.join(', ')}; extensions: ${SOURCE_SCAN_EXTENSIONS.join(', ')}), but this scan covered roots: ${coverage.roots.join(', ')}; extensions: ${coverage.extensions.join(', ')}`
    )
    this.name = 'SourceScanScopeError'
  }
}

/** The inventory record, assembled from the repository's own sources. */
export const railwayMigrationAcceptanceInventoryEffect = (options: SourceScanOptions = {}) =>
  Effect.gen(function* () {
    const coverage = sourceScanCoverage(options)
    // An acceptance record describes the approved scope. A narrowed scan may be
    // run and reported on its own, but it may not be recorded as the acceptance
    // record: a record that claimed the approved scope over a narrower scan
    // would report coverage the scan never had.
    if (coverage.narrowed) return yield* Effect.fail(new SourceScanScopeError(coverage))
    const dependencies = yield* inventoryDatabaseDependenciesEffect(options)
    const markers = yield* scanForbiddenMigrationMarkersEffect(options)
    return {
      databaseDependencies: dependencies.hits,
      forbiddenMigrationMarkers: markers.hits,
      scanCoverage: coverage,
      // Every path the scan could not read. A non-empty list means the scan did
      // not see the whole approved scope, so the record is incomplete and the
      // qualification fails closed on it.
      scanIncomplete: sorted([...new Set([...dependencies.unreadable, ...markers.unreadable])]),
      freshnessQualification: FRESHNESS_QUALIFICATION,
      childScopes: CHILD_SCOPES,
      relatedPullRequests: RELATED_PULL_REQUESTS,
      remainingAcceptance: REMAINING_ACCEPTANCE,
    }
  })

/** The inventory record, assembled from the repository's own sources. */
export function railwayMigrationAcceptanceInventory(options: SourceScanOptions = {}): {
  databaseDependencies: string[]
  forbiddenMigrationMarkers: string[]
  scanCoverage: SourceScanCoverage
  scanIncomplete: string[]
  freshnessQualification: typeof FRESHNESS_QUALIFICATION
  childScopes: typeof CHILD_SCOPES
  relatedPullRequests: typeof RELATED_PULL_REQUESTS
  remainingAcceptance: typeof REMAINING_ACCEPTANCE
} {
  return runHostSync(railwayMigrationAcceptanceInventoryEffect(options))
}
