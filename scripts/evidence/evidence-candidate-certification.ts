/// <reference lib="es2023.array" />
import { Effect, Result } from 'effect'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HostOperationFailure, hostSync, runHostSync } from '../tooling/host-effect.ts'
import {
  ACCEPTANCE_IDS,
  checkExecutionReference,
  repositoryIo,
  gitCheckout,
  parseJunit,
  REQUIRED_IDS,
  REQUIREMENT_IDS,
  runCommand,
  safeRepoPath,
  type EvidenceEntry,
  type ExecutionCheck,
  type ExecutionReference,
  type JunitReceipt,
  type ManifestDocument,
} from './evidence-manifest.ts'
import { isIntegrationTestFile } from '../ci/integration-inventory.ts'

// Exact-candidate certification runner for Adea #1225, #1223 and #1224.
//
// The generic manifest validator (`scripts/evidence/evidence-manifest.ts`, merged in
// #1236) decides whether a requirement id is internally consistent. It answers
// a different question: is one requirement or A-id covered by a candidate
// artifact that was built from an exact commit, at an exact package version,
// by a named test, at a named evidence class.
//
// This runner answers that question. For every id in the #1225 universe it
// records:
//
//   - the exact repository commit the evidence is bound to,
//   - the owning workspace package and its version at that commit,
//   - the test file and the declared test titles,
//   - the evidence class (source, disposable integration, packaged/native,
//     deployed, or owner daily-driver) and the status of that class.
//
// The runner never certifies what it did not observe. An id is certified only
// when every required class for it is verified at one commit. Everything else
// stays visible as `stale`, `unavailable`, `rejected` or `pending`, with the
// reason attached.
//
// It is read-only with respect to every file it reads. The only writes are
// into a temporary directory that it removes again, and the optional report
// path given with `--out`.

/**
 * The artefacts this runner reads and writes. Every one of them is declared here, so a field is read
 * from a shape rather than from an assertion: the evidence manifest, the candidate artifact manifest,
 * the execution receipts, the readiness inventory, the certification map and the report.
 */

/** One receipt's own fields: the envelope the shared check accepted, as this runner reads it. */
export interface EvidenceReceiptRecord {
  readonly file: string
  readonly command: string
  readonly sourceSha: string
  readonly ids: readonly string[]
  readonly summary: { readonly pass: number; readonly fail: number }
}

/** An execution envelope the generic manifest cited, re-read and bound to the pinned revision. */
export interface EvidenceReceipt {
  readonly path: string | null
  readonly file: string
  readonly command: string
  readonly sourceSha: string
  readonly ids: readonly string[]
  readonly pass: number
  readonly fail: number
  readonly passing: string[]
}

/** The checkout reads this runner makes: whether a commit exists, and one blob at a commit. */
export interface CertificationCheckout {
  readonly root: string
  commitExists(sha: string): boolean
  blobAtSha(sha: string, path: string): { readonly regular: boolean; bytes(): Buffer } | null
}

/** The workspace package that owns a path, with the version it declares at a commit. */
export interface PackageOwner {
  readonly path: string
  readonly name: string
  readonly version: string | null
  readonly private: boolean
}

/** How far the pinned manifest is behind the certification base. */
export interface RevisionDistance {
  readonly behind: number | null
  readonly relation: string
}

/** The repository's own lanes, read from its own definitions at a revision. */
export interface RepositoryLanes {
  readonly unit: Set<string>
  readonly integration: Set<string>
}

/** One rejected candidate manifest entry, with the status and the reason it was rejected. */
export interface CandidateArtifactRejection {
  readonly candidateId: string | null
  readonly status: string
  readonly reason: string
}

/** One candidate the manifest accepted: a packaged or deployed artifact bound to the base. */
export interface AcceptedCandidate {
  readonly candidateId: string
  readonly commit: string
  readonly channel: string
  readonly evidenceClass: string
  readonly contractVersion: string | null
  readonly ids: string[]
  readonly command: string | null
  readonly artifactCount: number
}

/** The candidate artifact manifest, validated. */
export interface CandidateArtifacts {
  readonly status: string
  readonly candidates: AcceptedCandidate[]
  readonly rejections: CandidateArtifactRejection[]
}

/** What a receipt run at the certification base reproduced. */
export interface Reproduction {
  readonly status: string
  readonly passing: readonly string[]
}

/** One presence probe of the readiness record: a `git grep` over its paths at a revision. */
export interface ReadinessProbe {
  readonly pattern: string
  readonly paths: readonly string[]
  readonly pathPattern?: string
  readonly ignoreCase?: boolean
  readonly testFilesOnly?: boolean
}

/** One criterion of the readiness record, and the ids it comes from. */
export interface ReadinessCriterion {
  readonly id: string
  readonly category?: string
  readonly source?: string
  readonly method?: { readonly kind?: string; readonly probes?: readonly string[] }
}

/** The probes executed for one readiness criterion at the frozen candidate. */
export interface ReadinessProbeResult {
  readonly criterion: string
  readonly category?: string
  readonly revision: string
  readonly status: string
  readonly probes: readonly {
    readonly probe: string
    readonly count: number
    readonly files: readonly string[]
    readonly status: string
  }[]
}

/** One discovered lead for a gap: a file whose content mentions the gap's subject. */
export interface DiscoveredLead {
  readonly file: string
  readonly score: number
  readonly tokens: readonly string[]
  readonly lane: string
  readonly laneReason: string | null
}

/** The available qualifications for one gap at a revision. */
export interface DiscoveredQualification {
  readonly gap: string
  readonly tokens: readonly string[]
  readonly subject: string | null
  readonly subjectMatches?: number
  readonly leads: DiscoveredLead[]
  readonly unmentioned: readonly string[]
}

/** One row of the certification map. */
export interface CertificationRow {
  readonly id: string
  readonly group: string
  readonly status: string
  readonly disposition: string
  readonly evidenceClass: string | null
  readonly commit: string | null
  readonly pinnedCommit?: string | null
  readonly package: PackageOwner | null
  readonly test: { readonly path: string } | null
  readonly tests?: readonly string[]
  readonly classes?: readonly string[]
  readonly titles: readonly string[]
  readonly receipts?: readonly string[]
  readonly reasons: readonly string[]
  readonly gaps: readonly string[]
  readonly readiness?: readonly ReadinessCriterion[]
  readonly discovered?: readonly DiscoveredQualification[]
  readonly blockingGates: readonly string[]
}

/** One command a journey ran, and what it reported. */
export interface CommandResult {
  readonly error?: Error
  readonly signal?: string | number | null
  readonly status: number | null
  readonly stderr?: string | Buffer | null
  readonly stdout?: string | Buffer | null
}

/**
 * The spawn options a journey executes with: every command runs in a directory, under a bound, and
 * reads the environment it is handed. Only `env` is optional: a command that inherits the parent's
 * environment names none.
 */
export interface JourneySpawnOptions {
  readonly cwd: string
  readonly encoding: BufferEncoding
  readonly timeout: number
  readonly maxBuffer: number
  readonly env?: Record<string, string | undefined>
}

/** Runs one journey command; a test lane injects a fake that answers without spawning. */
export type JourneyExecutor = (
  command: string,
  args: string[],
  options: JourneySpawnOptions
) => CommandResult

/** One package built from the pinned commit. */
export interface JourneyBuild {
  readonly package: string
  readonly status: string
  readonly exitCode: number | null
  readonly durationMs?: number
  readonly command?: string
  readonly stderr?: string | Buffer | null
}

/** One test file run in a journey. */
export interface JourneyTestResult {
  readonly file: string
  readonly command: string
  readonly exitCode: number | null
  readonly status: string
  readonly pass: number
  readonly fail: number
  readonly timeouts: number
  readonly durationMs: number
  readonly passing: string[]
  readonly failed: string[]
  readonly stderr: string | Buffer | null
}

/** One package-consumer check: the packed artifact installed as an outside consumer would. */
export interface JourneyConsumer {
  readonly kind: string
  readonly package: string
  readonly status: string
  readonly command: string
  readonly exitCode: number | null
  readonly artifactDigest?: string
  readonly declared?: { readonly name: string; readonly version: string }
  readonly installed?: { readonly name: string; readonly version: string }
  readonly workspaceRanges?: string[]
  readonly problems?: string[]
  readonly reason: string | null
}

/** The dependency tree installed into a clean checkout. */
export interface InstalledDependencies {
  readonly installed: boolean
  readonly reason?: string
  readonly workspaces?: number
  readonly linked?: string[]
}

/** One lane's journey over a clean checkout of the certification base. */
export interface Journey {
  readonly kind: string
  readonly status: string
  readonly command: string | null
  readonly exitCode: number | null
  readonly checkout?: string
  readonly conditions?: string | null
  readonly dependencies?: InstalledDependencies
  readonly builds?: JourneyBuild[]
  readonly consumers?: JourneyConsumer[]
  readonly results: JourneyTestResult[]
  readonly skipped?: number
  readonly reason: string | null
  readonly detail?: { readonly missing: string[]; readonly extra: string[] }
}

/** A package manifest as the consumer journey reads it. */
export interface DeclaredPackage {
  readonly name: string
  readonly version: string
  readonly dependencies?: Record<string, unknown>
  readonly devDependencies?: Record<string, unknown>
  readonly exports?: unknown
}

/** A qualification the runner named instead of running. */
export interface UnrunnableQualification {
  readonly file: string
  readonly reason: string
}

/** An external gate that stays open, with the owner who can close it. */
export interface CertificationGate {
  readonly id: string
  readonly label: string
  readonly owner: string
  readonly reason: string
  readonly status?: string
}

/** The certification report the runner writes. */
export interface CertificationReport {
  readonly schema: string
  readonly issues: readonly number[]
  readonly generatedFrom: string
  readonly base: {
    readonly repository: string
    readonly commit: string
    readonly branch: string
    readonly clean: boolean
  }
  readonly candidate: {
    readonly repository: string
    readonly commit: string
    readonly packageVersion: string | null
    readonly frozen: boolean
    readonly note: string
  }
  readonly manifest: {
    readonly path: string
    readonly pinnedCommit: string | null
    readonly contractVersions: readonly string[]
    readonly behind: number | null
    readonly sourceComparisonAvailable: boolean
    readonly relation: string
    readonly stale: boolean
    readonly changedTests: string[]
    readonly changedReceipts: string[]
    readonly receiptProblems: readonly string[]
  }
  readonly counts: {
    readonly byStatus: Record<string, number>
    readonly byClass: Record<string, number>
    readonly total: number
    readonly certified: number
    readonly sourceVerified: number
    readonly byDisposition: Record<string, number>
    readonly pendingGates: number
  }
  readonly classes: { readonly all: readonly string[]; readonly machine: readonly string[] }
  readonly readinessProbes: readonly ReadinessProbeResult[]
  readonly unrunnableQualifications: readonly UnrunnableQualification[]
  readonly entries: readonly CertificationRow[]
  readonly candidates: {
    readonly status: string
    readonly accepted: readonly {
      readonly candidateId: string
      readonly commit: string
      readonly channel: string
      readonly evidenceClass: string
      readonly status: string
      readonly ids: string[]
    }[]
    readonly rejected: readonly CandidateArtifactRejection[]
  }
  readonly journeys: readonly Journey[]
  readonly gates: readonly CertificationGate[]
  readonly certification: {
    readonly certified: number
    readonly sourceVerified: number
    readonly total: number
    readonly state: string
    readonly statement: string
  }
}

/**
 * The ids this certification covers, named once as a list so that a loop over them types its id.
 * The names themselves still come from the generic manifest validator, and are re-exported below.
 */
const REQUIRED_ID_LIST: readonly string[] = REQUIRED_IDS

const CERTIFICATION_SCHEMA = 'adea.evidence.candidate-certification.v1'
const CANDIDATE_ARTIFACT_SCHEMA = 'adea.evidence.candidate-artifacts.v1'
const CERTIFICATION_ISSUES: readonly number[] = Object.freeze([1225, 1223, 1224])
export const HOME_REPOSITORY = 'adea'

/**
 * The evidence classes, weakest first. A class is not a rank of confidence on
 * its own: it names where the evidence was produced. `owner-daily-driver` is
 * the owner's own acceptance and is not a machine class, so it is reported
 * beside the others instead of being ordered among them.
 */
export const CLASS = Object.freeze({
  source: 'source',
  disposableIntegration: 'disposable-integration',
  packagedNative: 'packaged-native',
  deployed: 'deployed',
  ownerDailyDriver: 'owner-daily-driver',
})

export const EVIDENCE_CLASSES: readonly string[] = Object.freeze([
  CLASS.source,
  CLASS.disposableIntegration,
  CLASS.packagedNative,
  CLASS.deployed,
  CLASS.ownerDailyDriver,
])

/** Classes a machine can reach in this repository without a release. */
const MACHINE_CLASSES: readonly string[] = Object.freeze([
  CLASS.source,
  CLASS.disposableIntegration,
  CLASS.packagedNative,
  CLASS.deployed,
])

export const CLASS_STATUS = Object.freeze({
  verified: 'verified',
  carried: 'carried',
  stale: 'stale',
  unavailable: 'unavailable',
  rejected: 'rejected',
  pending: 'pending',
})

/**
 * The disposition of one row, in the vocabulary the certification is read in.
 *
 *   - `passed`      a qualifying test ran at the frozen candidate and passed.
 *   - `failed`      a qualifying test ran at the frozen candidate and failed,
 *                   or the claim was rejected.
 *   - `skipped`     a qualifying test exists and is named, but this lane does
 *                   not run it.
 *   - `unavailable` the row's evidence needs an artifact, an environment or a
 *                   head that is not available here.
 *   - `untestable`  no test and no probe can evidence the row at this commit.
 *                   A new test or a decision is required.
 */
const DISPOSITION = Object.freeze({
  passed: 'passed',
  failed: 'failed',
  skipped: 'skipped',
  unavailable: 'unavailable',
  untestable: 'untestable',
})

const DISPOSITIONS: readonly string[] = Object.freeze(Object.values(DISPOSITION))

/**
 * The gates that stay open no matter how much source evidence exists. They are
 * external to this repository, so the runner reports them instead of
 * pretending they were met.
 */
const GATES: readonly CertificationGate[] = Object.freeze([
  {
    id: 'native-candidate',
    label: 'native/platform candidate head',
    owner: 'candidate owners',
    reason:
      'No exact candidate head is pinned for #1181, #1182, #1177 or #1180 in this checkout, so no native artifact can be bound to a commit.',
  },
  {
    id: 'control-plane-candidate',
    label: 'control-plane candidate head (CP #943)',
    owner: 'control-plane owners',
    reason:
      'CP #943 has no pinned head in this checkout. The control-plane repository is read-only here and its candidate versioning is not published.',
  },
  {
    id: 'packaged-native',
    label: 'packaged/native candidate artifact',
    owner: 'release owners',
    reason:
      'No packaged candidate artifact is published for this milestone, and this task does not authorize a release.',
  },
  {
    id: 'deployed',
    label: 'deployed candidate environment',
    owner: 'release owners',
    reason:
      'No deployed environment is available, and this task does not authorize access to production.',
  },
  {
    id: 'cross-product',
    label: 'joined Adea x control-plane product journey',
    owner: 'both product owners',
    reason:
      'The joined journey needs one exact pair of heads from both repositories. Neither side has a pinned candidate head yet.',
  },
  {
    id: 'soak-24h',
    label: '24-hour soak',
    owner: 'release owners',
    reason:
      'A 24-hour soak is not run here. This task does not authorize long paid or production soaks.',
  },
  {
    id: 'performance-cost',
    label: 'performance and cost budgets',
    owner: 'release owners',
    reason:
      'The latency, load and cost criteria have no approved thresholds and no meter. Nothing is measured for them here.',
  },
  {
    id: 'owner-acceptance',
    label: 'owner daily-driver acceptance',
    owner: 'owner',
    reason:
      'The owner daily-driver journey is a human decision. It is reported as open and never inferred.',
  },
  {
    id: 'ui-evidence',
    label: 'UI evidence',
    owner: 'Claude',
    reason:
      'UI evidence is supplied by Claude. This runner certifies non-UI evidence only and does not implement or measure UI.',
  },
])

/** Path segments that mark a helper or fixture module rather than a product surface. */
const HELPER_SEGMENTS = new Set([
  '__fixtures__',
  'fixture',
  'fixtures',
  'helper',
  'helpers',
  'mocks',
  'stubs',
  'test-helpers',
])

const HELPER_NAME = /(^|[-._])(fixture|fixtures|helper|helpers|mock|stub)([-._]|$)/

/** A file whose name is a test or a spec, whatever its subject says. */
const TEST_FILE_NAME = /(\.test|\.spec)\.[cm]?[jt]sx?$/

/** A file whose whole name says it is a helper or a fixture module. */
const HELPER_STEM =
  /^(fixture|fixtures|helper|helpers|mock|mocks|stub|stubs|test-helpers)(\.test|\.spec)?\.[cm]?[jt]sx?$/

/** A test file that must run under the browser export condition. */
const BROWSER_CONDITION_FILES = new Set(['apps/web/test/account-directory-pages.test.ts'])

/** Test files that need a local database and therefore the disposable lane. */
const INTEGRATION_PATH = /(^|\/)tests?\/integration\//

const SHA = /^[0-9a-f]{40}$/
const SHA256 = /^[0-9a-f]{64}$/
/** A test file, in the sense the readiness record uses the term. */
const TEST_FILE = /(\.test\.[cm]?[jt]sx?$)|(^|\/)(tests?|e2e)\//

/** True when the value can carry fields at all, whatever it declares them to be. */
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const sha256Hex = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex')

/** Repository-relative POSIX path, rejected when it escapes the repository. */
export function safePath(path: string): string | null {
  return safeRepoPath(path)
}

/**
 * True when the path names a helper or fixture module rather than a product
 * surface. A claim that rests only on such a path is an overclaim: it proves
 * that a test double works, never that the product does.
 */
export function isHelperOnlyPath(path: unknown): boolean {
  if (typeof path !== 'string' || path.length === 0) return false
  const segments = path.split('/')
  const name = segments[segments.length - 1]
  // A directory named for helpers or fixtures decides on its own, whatever the
  // file inside it is called.
  if (segments.slice(0, -1).some((segment) => HELPER_SEGMENTS.has(segment))) return true
  // A test file is a test, not a helper or fixture module, unless its whole
  // name says it is one. A subject that merely mentions a fixture
  // ("build-auth-fixture-interrupt.test.ts") is a product test, and rejecting
  // it would discard legitimate evidence.
  if (TEST_FILE_NAME.test(name) && !HELPER_STEM.test(name)) return false
  if (HELPER_NAME.test(name)) return true
  return false
}

/**
 * The files the repository's own lanes run, read from the repository's own
 * definitions at a revision.
 *
 * The unit lane is the path list of the `test:coverage` script. The
 * integration lane is the inventory the integration runner discovers. A
 * discovered qualification that no lane of this repository runs is not run
 * here either: running it in the wrong lane turns an environment difference
 * into an apparent product failure.
 *
 * The scripts are grouped into domain directories, so the coverage lane's
 * `scripts/*.test.ts` entry selects the scripts lane rather than one flat
 * directory: the token covers every test file below `scripts/`, at whatever
 * depth its domain directory puts it.
 */
const failWith = (error: unknown) => Effect.fail(new HostOperationFailure(error))

function repositoryLaneFilesEffect(
  revision: string,
  cwd: string
): Effect.Effect<RepositoryLanes, HostOperationFailure> {
  return Effect.gen(function* () {
    const manifestBlob = yield* hostSync(() =>
      runCommand('git', ['show', `${revision}:package.json`], { cwd })
    )
    const manifest: { scripts?: Record<string, string> } = JSON.parse(manifestBlob)
    const coverage = manifest.scripts?.['test:coverage'] ?? ''
    const unitPaths = new Set<string>()
    const unitDirectories = new Set<string>()
    for (const token of coverage.split(/\s+/).filter(Boolean)) {
      if (token.includes('*')) continue
      if (!token.startsWith('packages/') && !token.startsWith('apps/')) continue
      unitPaths.add(token)
    }
    const tree: string[] = (yield* hostSync(() =>
      runCommand('git', ['ls-tree', '-r', '--name-only', revision], {
        cwd,
        maxBuffer: 1024 * 1024 * 64,
      })
    ))
      .split('\n')
      .filter(Boolean)
    // A lane entry can name a directory as well as a file. A token that is a
    // directory in the tree covers every file under it.
    for (const token of unitPaths) {
      if (tree.some((path) => path.startsWith(`${token}/`))) unitDirectories.add(token)
    }
    const unit = new Set<string>()
    const integration = new Set<string>()
    const scriptsLane = coverage.includes('scripts/*.test.ts')
    for (const path of tree) {
      if (scriptsLane && /^scripts\/(?:[^/]+\/)*[^/]+\.test\.ts$/.test(path)) {
        unit.add(path)
      }
      if (unitPaths.has(path)) unit.add(path)
      for (const directory of unitDirectories) {
        if (path.startsWith(`${directory}/`)) unit.add(path)
      }
      if (path.startsWith('packages/') && path.includes('/tests/integration/')) {
        if (isIntegrationTestFile(path)) integration.add(path)
      }
      if (path.startsWith('apps/web/test/integration/') && isIntegrationTestFile(path)) {
        integration.add(path)
      }
    }
    return { unit, integration }
  })
}

export function repositoryLaneFiles(revision: string, cwd: string): RepositoryLanes {
  return runHostSync(repositoryLaneFilesEffect(revision, cwd))
}

/**
 * The lane a file belongs to in this repository, or null when no lane of the
 * repository runs it.
 */
export function repositoryLaneFor(
  file: string,
  lanes: RepositoryLanes
): 'unit' | 'integration' | null {
  if (lanes.unit.has(file)) return 'unit'
  if (lanes.integration.has(file)) return 'integration'
  return null
}

/**
 * The files at a revision that demand the Docker capture provisioning. Those
 * files need a second, separately provisioned disposable instance; they refuse
 * to skip silently, so they are named rather than run without it.
 */
function captureProvisioningFilesEffect(
  revision: string,
  cwd: string,
  files: readonly string[]
): Effect.Effect<string[]> {
  return Effect.gen(function* () {
    const required: string[] = []
    for (const file of files) {
      const read = yield* Effect.result(
        hostSync(() =>
          runCommand('git', ['show', `${revision}:${file}`], {
            cwd,
            maxBuffer: 1024 * 1024 * 16,
          })
        )
      )
      if (Result.isFailure(read)) continue
      if (read.success.includes('MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL')) required.push(file)
    }
    return required
  })
}

export function captureProvisioningFiles(
  revision: string,
  cwd: string,
  files: readonly string[]
): string[] {
  return runHostSync(captureProvisioningFilesEffect(revision, cwd, files))
}

/** The evidence class a test file can produce at most. */
function classForTestPath(path: string): string {
  if (INTEGRATION_PATH.test(path)) return CLASS.disposableIntegration
  return CLASS.source
}

/** The class a candidate artifact may claim. */
function classForChannel(channel: unknown): string | null {
  if (channel === 'packaged') return CLASS.packagedNative
  if (channel === 'deployed') return CLASS.deployed
  return null
}

/**
 * A checkout that also names its root.
 *
 * The merged validator's `gitCheckout` closes over the root but does not
 * expose it, and this runner has to root its own git reads (the archive, the
 * tree listing, the diff) in the same directory.
 */
export function repositoryCheckout(root: string): CertificationCheckout {
  const checkout = gitCheckout(root)
  return { ...checkout, root }
}

/**
 * The workspace package that owns a path, with the version it declares at the
 * given commit. The version is read from the committed blob, so it is the
 * version at that revision and not the version in the working tree.
 *
 * The lookup walks up the path and reads one blob per directory. The result is
 * memoised per checkout and revision, because the certification map asks for
 * the same package once per id and every git read costs a subprocess.
 */
const packageCache = new WeakMap<CertificationCheckout, Map<string, PackageOwner | null>>()

export function owningPackage(
  checkout: CertificationCheckout,
  sha: string,
  path: string
): PackageOwner | null {
  if (typeof sha !== 'string' || sha.length === 0 || !checkout.commitExists(sha)) return null
  let byRevision = packageCache.get(checkout)
  if (byRevision === undefined) {
    byRevision = new Map<string, PackageOwner | null>()
    packageCache.set(checkout, byRevision)
  }
  const segments = path.split('/')
  for (let index = segments.length - 1; index > 0; index -= 1) {
    const directory = segments.slice(0, index).join('/')
    const key = `${sha}\u0000${directory}`
    if (byRevision.has(key)) {
      const cached = byRevision.get(key)
      if (cached !== null && cached !== undefined) return cached
      continue
    }
    const manifestPath = `${directory}/package.json`
    const blob = checkout.blobAtSha(sha, manifestPath)
    if (blob === null || !blob.regular) {
      byRevision.set(key, null)
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(blob.bytes().toString('utf8'))
    } catch {
      byRevision.set(key, null)
      return null
    }
    if (!isObject(parsed) || typeof parsed.name !== 'string') {
      byRevision.set(key, null)
      return null
    }
    const owner: PackageOwner = {
      path: directory,
      name: parsed.name,
      version: typeof parsed.version === 'string' ? parsed.version : null,
      private: parsed.private === true,
    }
    byRevision.set(key, owner)
    return owner
  }
  return null
}

/**
 * How far the pinned manifest is behind the certification base. `behind` is
 * null when the two revisions are unrelated or the base is not known locally.
 */
function revisionDistanceEffect(
  checkout: CertificationCheckout,
  pinned: string,
  base: string
): Effect.Effect<RevisionDistance, HostOperationFailure> {
  return Effect.gen(function* () {
    if (pinned === base) return { behind: 0, relation: 'same' }
    if (
      !(yield* hostSync(() => checkout.commitExists(pinned))) ||
      !(yield* hostSync(() => checkout.commitExists(base)))
    ) {
      return { behind: null, relation: 'unknown' }
    }
    const output = yield* Effect.result(
      hostSync(() =>
        runCommand('git', ['rev-list', '--count', `${pinned}..${base}`], {
          cwd: checkout.root,
        })
      )
    )
    if (Result.isFailure(output)) return { behind: null, relation: 'unknown' }
    const behind = Number(output.success.trim())
    if (!Number.isSafeInteger(behind) || behind < 0) return { behind: null, relation: 'unknown' }
    return { behind, relation: behind === 0 ? 'same' : 'descendant' }
  })
}

export function revisionDistance(
  checkout: CertificationCheckout,
  pinned: string,
  base: string
): RevisionDistance {
  return runHostSync(revisionDistanceEffect(checkout, pinned, base))
}

/**
 * The files a pinned evidence set cites that changed between the pinned
 * revision and the certification base. A receipt for a changed file describes
 * a tree that no longer exists, so it is stale and has to be re-run.
 * Returns null when an endpoint is unavailable; this is not an empty diff.
 */
function changedSinceEffect(
  checkout: CertificationCheckout,
  pinned: string,
  base: string,
  paths: readonly string[]
): Effect.Effect<string[] | null, HostOperationFailure> {
  return Effect.gen(function* () {
    const unique = [...new Set(paths)].toSorted()
    if (unique.length === 0) return []
    // Unknown history is not evidence of unchanged content. The report keeps
    // this comparison unavailable and refuses to carry pinned receipts.
    if (
      !(yield* hostSync(() => checkout.commitExists(pinned))) ||
      !(yield* hostSync(() => checkout.commitExists(base)))
    )
      return null
    const output = yield* hostSync(() =>
      runCommand('git', ['diff', '--name-only', `${pinned}..${base}`, '--', ...unique], {
        cwd: checkout.root,
        maxBuffer: 1024 * 1024 * 8,
      })
    )
    const changed = new Set(output.split('\n').filter(Boolean))
    return unique.filter((path) => changed.has(path))
  })
}

export function changedSince(
  checkout: CertificationCheckout,
  pinned: string,
  base: string,
  paths: readonly string[]
): string[] | null {
  return runHostSync(changedSinceEffect(checkout, pinned, base, paths))
}

/**
 * Reads the execution envelopes the generic manifest cites. Each envelope is a
 * claim plus runner output in one hashed artifact. The runner re-reads them
 * from the working tree and binds them to the pinned revision, so a receipt
 * copied from another repository or revision cannot be used here.
 */
function readReceiptsEffect(
  manifest: ManifestDocument,
  root: string
): Effect.Effect<
  { receipts: Map<string, EvidenceReceipt>; problems: string[] },
  HostOperationFailure
> {
  return Effect.scoped(
    Effect.gen(function* () {
      const receipts = new Map<string, EvidenceReceipt>()
      const rejectedPaths = new Set<string>()
      const problems: string[] = []
      const io = yield* Effect.acquireRelease(
        hostSync(() => repositoryIo({ [HOME_REPOSITORY]: root })),
        (owned) => Effect.sync(() => owned.close())
      )
      for (const entry of manifest.entries ?? []) {
        for (const item of entry.repoEvidence ?? []) {
          if (item.kind !== 'execution-reference') continue
          // Both citation kinds carry `kind`, so the check above is what narrows this one.
          const executionReference = item as ExecutionReference
          const path = safePath(String(item.path))
          let problem: string | null | undefined =
            path === null ? 'unsafe execution reference path' : null
          const checked: ExecutionCheck | null =
            path === null
              ? null
              : yield* hostSync(() =>
                  checkExecutionReference(executionReference, entry.id, io, manifest)
                )
          // A citation refused before it was checked keeps that refusal; a checked one reports its
          // own problem, which is `undefined` when there is none.
          if (checked !== null) problem ??= 'problem' in checked ? checked.problem : undefined
          const record = checked === null || 'problem' in checked ? undefined : checked.record
          const passing = checked === null || 'problem' in checked ? undefined : checked.passing
          const references = (entry.repoEvidence ?? []).filter(
            (reference) => reference.kind === 'test-reference'
          )
          if (
            problem === undefined &&
            references.length > 0 &&
            !references.some(
              (reference) =>
                reference.repository === item.repository && reference.path === record?.file
            )
          ) {
            problem = 'execution receipt file does not match any cited test reference'
          }
          if (
            !problem &&
            passing !== undefined &&
            references.some(
              (reference) =>
                reference.repository === item.repository &&
                reference.path === record?.file &&
                !passing.has(reference.name ?? '')
            )
          ) {
            problem = 'execution receipt does not pass every cited test title for its file'
          }
          if (path === null || record === undefined || passing === undefined || problem) {
            rejectedPaths.add(String(item.path))
            problems.push(`${entry.id}: execution receipt ${String(item.path)}: ${problem}`)
            continue
          }
          const envelope = record as unknown as EvidenceReceiptRecord
          receipts.set(path, {
            path,
            file: envelope.file,
            command: envelope.command,
            sourceSha: envelope.sourceSha,
            ids: envelope.ids,
            pass: envelope.summary.pass,
            fail: envelope.summary.fail,
            passing: [...passing],
          })
        }
      }
      // A passing citation cannot mask another invalid citation of the same artifact.
      for (const path of rejectedPaths) receipts.delete(path)
      return { receipts, problems }
    })
  )
}

export function readReceipts(
  manifest: ManifestDocument,
  root: string
): { receipts: Map<string, EvidenceReceipt>; problems: string[] } {
  return runHostSync(readReceiptsEffect(manifest, root))
}

/**
 * Validates a candidate artifact manifest.
 *
 * The manifest is the only way a packaged or deployed candidate enters this
 * runner, so every field it declares is checked before any artifact is read.
 * A missing, stale or incompatible manifest is reported with its own status.
 * It is never treated as an empty candidate list, and it is never silently
 * accepted.
 */
/** The inputs the candidate manifest is validated against. */
export interface CandidateArtifactValidation {
  readonly baseHead: string
  readonly contractVersions: readonly string[]
  readonly checkout: CertificationCheckout
  readonly root: string
}

export function validateCandidateArtifacts(
  raw: unknown,
  { baseHead, contractVersions, checkout, root }: CandidateArtifactValidation
): CandidateArtifacts {
  const rejections: CandidateArtifactRejection[] = []
  if (raw === null || raw === undefined) {
    return {
      status: 'missing',
      candidates: [],
      rejections: [
        {
          candidateId: null,
          status: 'missing',
          reason:
            'No candidate artifact manifest was supplied, so no packaged or deployed candidate can be bound to a commit.',
        },
      ],
    }
  }
  if (!isObject(raw)) {
    return {
      status: 'incompatible',
      candidates: [],
      rejections: [
        { candidateId: null, status: 'incompatible', reason: 'The manifest is not a JSON object.' },
      ],
    }
  }
  if (raw.schema !== CANDIDATE_ARTIFACT_SCHEMA) {
    rejections.push({
      candidateId: null,
      status: 'incompatible',
      reason: `The manifest schema is ${String(raw.schema)}, not ${CANDIDATE_ARTIFACT_SCHEMA}.`,
    })
  }
  if (!Array.isArray(raw.candidates)) {
    rejections.push({
      candidateId: null,
      status: 'incompatible',
      reason: 'The manifest does not list candidates.',
    })
    return { status: 'incompatible', candidates: [], rejections }
  }
  if (!Array.isArray(contractVersions) || contractVersions.length === 0) {
    rejections.push({
      candidateId: null,
      status: 'incompatible',
      reason:
        'The evidence manifest declares no compatible contract version, so no candidate contract can be accepted.',
    })
  }
  if (typeof raw.baseHead !== 'string' || !SHA.test(raw.baseHead)) {
    rejections.push({
      candidateId: null,
      status: 'incompatible',
      reason: 'The manifest does not pin a 40-character base commit.',
    })
  } else if (raw.baseHead !== baseHead) {
    rejections.push({
      candidateId: null,
      status: 'stale',
      reason: `The manifest pins base ${raw.baseHead}, not the certification base ${baseHead}.`,
    })
  }
  if (
    typeof raw.contractVersion !== 'string' ||
    !Array.isArray(contractVersions) ||
    !contractVersions.includes(raw.contractVersion)
  ) {
    rejections.push({
      candidateId: null,
      status: 'incompatible',
      reason: `The manifest contract ${raw.contractVersion} is not compatible with the evidence manifest.`,
    })
  }

  // A manifest that is stale or incompatible cannot carry any candidate. The
  // candidates are not read, so a stale manifest never contributes evidence.
  const manifestStatus = rejections.find(
    (rejection) => rejection.status === 'stale' || rejection.status === 'incompatible'
  )
  if (manifestStatus !== undefined) {
    return { status: manifestStatus.status, candidates: [], rejections }
  }

  const candidates: AcceptedCandidate[] = []
  for (const candidate of raw.candidates) {
    const candidateId =
      isObject(candidate) && typeof candidate.candidateId === 'string'
        ? candidate.candidateId
        : null
    const reject = (status: string, reason: string): number =>
      rejections.push({ candidateId, status, reason })
    if (!isObject(candidate)) {
      reject('incompatible', 'The candidate is not an object.')
      continue
    }
    if (candidateId === null || candidateId.length === 0) {
      reject('incompatible', 'The candidate does not name a candidateId.')
      continue
    }
    const claimedClass = candidate.evidenceClass
    if (typeof claimedClass !== 'string' || !EVIDENCE_CLASSES.includes(claimedClass)) {
      reject(
        'incompatible',
        `The candidate claims an unknown evidence class ${String(claimedClass)}.`
      )
      continue
    }
    const channelClass = classForChannel(candidate.channel)
    if (channelClass === null) {
      reject(
        'incompatible',
        `The candidate channel ${String(candidate.channel)} is not packaged or deployed.`
      )
      continue
    }
    if (channelClass !== claimedClass) {
      reject(
        'incompatible',
        `The candidate channel ${candidate.channel} cannot carry the ${claimedClass} evidence class.`
      )
      continue
    }
    const candidateCommit = candidate.commit
    if (typeof candidateCommit !== 'string' || !SHA.test(candidateCommit)) {
      reject('unavailable', 'The candidate does not pin an exact 40-character commit.')
      continue
    }
    if (!checkout.commitExists(candidateCommit)) {
      reject(
        'unavailable',
        `The candidate commit ${candidateCommit} is not present in this checkout, so no artifact can be bound to it.`
      )
      continue
    }
    if (candidateCommit !== baseHead) {
      reject(
        'stale',
        `The candidate commit ${candidateCommit} is not the certification base ${baseHead}.`
      )
      continue
    }
    const candidateContract = candidate.contractVersion
    if (
      typeof candidateContract !== 'string' ||
      !contractVersions.includes(candidateContract) ||
      candidateContract !== raw.contractVersion
    ) {
      reject(
        'incompatible',
        `The candidate contract ${String(candidateContract)} is not the manifest contract ${raw.contractVersion}.`
      )
      continue
    }
    if (candidate.status !== 'passed' || candidate.exitCode !== 0) {
      reject(
        'rejected',
        `The candidate run is not a passing run (status ${String(candidate.status)}).`
      )
      continue
    }
    if (!Array.isArray(candidate.ids) || candidate.ids.length === 0) {
      reject('rejected', 'The candidate lists no ids.')
      continue
    }
    const unknownIds = candidate.ids.filter((id: string) => !REQUIRED_IDS.includes(id))
    if (unknownIds.length > 0) {
      reject('rejected', `The candidate lists unknown ids ${unknownIds.join(' ')}.`)
      continue
    }
    const artifacts = Array.isArray(candidate.artifacts) ? candidate.artifacts : []
    if (artifacts.length === 0) {
      reject('rejected', 'The candidate declares no artifact.')
      continue
    }
    let artifactProblem: string | null = null
    for (const artifact of artifacts) {
      const path = safePath(artifact?.path)
      if (path === null) {
        artifactProblem = 'A candidate artifact path is not a safe repository path.'
        break
      }
      if (isHelperOnlyPath(path)) {
        artifactProblem = `The candidate artifact ${path} is a helper or fixture module, not a product artifact.`
        break
      }
      const absolute = join(root, path)
      if (!runHostSync(hostSync(() => existsSync(absolute)))) {
        artifactProblem = `The candidate artifact ${path} is missing.`
        break
      }
      if (typeof artifact.sha256 !== 'string' || !SHA256.test(artifact.sha256)) {
        artifactProblem = `The candidate artifact ${path} does not declare a sha256.`
        break
      }
      if (sha256Hex(runHostSync(hostSync(() => readFileSync(absolute)))) !== artifact.sha256) {
        artifactProblem = `The candidate artifact ${path} does not match its sha256.`
        break
      }
    }
    if (artifactProblem !== null) {
      reject('rejected', artifactProblem)
      continue
    }
    candidates.push({
      candidateId,
      commit: candidateCommit,
      channel: String(candidate.channel),
      evidenceClass: claimedClass,
      contractVersion: candidateContract,
      ids: [...candidate.ids],
      command:
        typeof candidate.command === 'string'
          ? candidate.command
          : candidate.command === undefined
            ? null
            : String(candidate.command),
      artifactCount: artifacts.length,
    })
  }
  const status = rejections.some((entry) => entry.status === 'rejected')
    ? 'rejected'
    : rejections.some((entry) => entry.status === 'stale')
      ? 'stale'
      : rejections.some((entry) => entry.status === 'incompatible')
        ? 'incompatible'
        : rejections.some((entry) => entry.status === 'unavailable')
          ? 'unavailable'
          : 'accepted'
  return { status, candidates, rejections }
}

/**
 * Builds the certification map.
 *
 * Every id in the #1225 universe gets an entry, whether or not the manifest
 * has evidence for it. The entry names the commit, the package and its
 * version at that commit, the test, the evidence class and the status of that
 * class. An id with no evidence is `pending` with the reason attached, and it
 * is never dropped from the map.
 *
 * The status vocabulary is deliberately narrow:
 *
 *   - `verified`  the cited tests were re-run at the certification base and
 *                 every declared title passed.
 *   - `carried`   the cited test file is byte-identical between the pinned
 *                 revision and the certification base, so the pinned receipt
 *                 still describes the base exactly, but this certification did
 *                 not re-run it.
 *   - `stale`     the cited test file changed, so the pinned receipt describes
 *                 a tree that no longer exists.
 *   - `rejected`  the claim rests only on a helper or fixture module, or the
 *                 receipt does not bind one revision.
 *   - `pending`   no repository evidence is mapped for the id.
 */
/** The inputs the certification map is built from. */
export interface CertificationMapInput {
  readonly manifest: ManifestDocument
  readonly receipts: ReadonlyMap<string, EvidenceReceipt>
  readonly checkout: CertificationCheckout
  readonly baseHead: string
  readonly changedTestFiles?: ReadonlySet<string>
  readonly reproduced?: ReadonlyMap<string, Reproduction>
  readonly readiness?: ReadonlyMap<string, readonly ReadinessCriterion[]>
  readonly discovered?: ReadonlyMap<string, readonly DiscoveredQualification[]>
}

export function buildCertificationMap({
  manifest,
  receipts,
  checkout,
  baseHead,
  changedTestFiles = new Set(),
  reproduced = new Map(),
  readiness = new Map(),
  discovered = new Map(),
}: CertificationMapInput): CertificationRow[] {
  const entries: CertificationRow[] = []
  const byId = new Map<string, EvidenceEntry>(
    (manifest.entries ?? []).map((entry): [string, EvidenceEntry] => [entry.id, entry])
  )
  for (const id of REQUIRED_ID_LIST) {
    const group = id.startsWith('REQ-') ? 'requirement' : 'acceptance'
    const entry = byId.get(id)
    if (entry === undefined) {
      entries.push({
        id,
        group,
        status: CLASS_STATUS.pending,
        disposition: DISPOSITION.untestable,
        evidenceClass: null,
        commit: null,
        package: null,
        test: null,
        titles: [],
        reasons: ['no evidence is mapped for this id in the evidence manifest'],
        gaps: [],
        blockingGates: GATES.map((gate) => gate.id),
      })
      continue
    }
    const repository = entry.repoEvidence?.[0]?.repository ?? HOME_REPOSITORY
    const pinned = manifest.repositories?.[repository]?.sourceSha ?? null
    const testReferences = (entry.repoEvidence ?? []).filter(
      (item) => item.kind === 'test-reference'
    )
    const executionReferences = (entry.repoEvidence ?? []).filter(
      (item) => item.kind === 'execution-reference'
    )
    const titles = testReferences.map((item) => ({
      path: item.path,
      name: item.name ?? '',
      helperOnly: isHelperOnlyPath(item.path),
    }))
    const primaryPath = testReferences[0]?.path ?? executionReferences[0]?.path ?? null
    const citedTestPaths = [...new Set(testReferences.map((item) => item.path))]
    const classes = [...new Set(citedTestPaths.map((path) => classForTestPath(path)))]
    // The strongest class among the cited tests is the class the id can claim.
    // A source test and a database-backed test together are disposable
    // integration evidence; the weaker class never overstates the stronger one.
    const evidenceClass =
      classes.length === 0
        ? null
        : classes.includes(CLASS.disposableIntegration)
          ? CLASS.disposableIntegration
          : CLASS.source
    const reasons: string[] = []
    const gaps: string[] = Array.isArray(entry.gaps) ? [...entry.gaps] : []

    if (titles.length === 0 && executionReferences.length === 0) {
      reasons.push('the manifest maps no repository evidence for this id')
    }
    const helperOnly = titles.length > 0 && titles.every((title) => title.helperOnly)
    if (helperOnly) {
      reasons.push(
        'every cited test lives in a helper or fixture module, which cannot evidence product behaviour'
      )
    }

    const receiptPaths = executionReferences.map((item) => item.path)
    const missingReceipts = receiptPaths.filter((path) => !receipts.has(path))
    const receiptCommits = new Set(receiptPaths.map((path) => receipts.get(path)?.sourceSha))
    const receiptCommit = receiptCommits.size === 1 ? [...receiptCommits][0] : null
    if (receiptCommits.size > 1) {
      reasons.push('the cited receipts bind more than one revision')
    }
    const changedTests = [...new Set(testReferences.map((item) => item.path))].filter((path) =>
      changedTestFiles.has(path)
    )

    // The cited tests are reproduced only when every cited file ran and every
    // declared title passed in that file.
    const reproductionProblems: string[] = []
    for (const title of titles) {
      const run = reproduced.get(title.path)
      if (run === undefined) {
        reproductionProblems.push(`${title.path} was not reproduced at the certification base`)
        continue
      }
      if (run.status !== 'passed') {
        reproductionProblems.push(`${title.path} did not pass at the certification base`)
        continue
      }
      if (!run.passing.includes(title.name)) {
        reproductionProblems.push(`the title "${title.name}" did not pass in ${title.path}`)
      }
    }
    const reproducedHere = titles.length > 0 && reproductionProblems.length === 0

    let status: string
    if (titles.length === 0 && executionReferences.length === 0) {
      status = CLASS_STATUS.pending
    } else if (helperOnly) {
      status = CLASS_STATUS.rejected
    } else if (executionReferences.length === 0) {
      status = CLASS_STATUS.pending
      reasons.push('the id declares test titles but no execution receipt')
    } else if (missingReceipts.length > 0 || receiptCommit === null) {
      status = CLASS_STATUS.rejected
      reasons.push('the cited execution receipt could not be read')
    } else if (reproducedHere) {
      status = CLASS_STATUS.verified
      reasons.push(`reproduced at the certification base ${baseHead}`)
    } else if (pinned !== null && !checkout.commitExists(pinned)) {
      status = CLASS_STATUS.unavailable
      reasons.push(
        'the pinned source object is unavailable; its receipt cannot establish unchanged candidate content'
      )
      reasons.push(...reproductionProblems)
    } else if (changedTests.length > 0) {
      status = CLASS_STATUS.stale
      reasons.push(
        `the cited test changed between ${String(receiptCommit).slice(0, 8)} and the certification base: ${changedTests.join(' ')}`
      )
      reasons.push(...reproductionProblems)
    } else {
      status = CLASS_STATUS.carried
      reasons.push(
        `the cited test is unchanged since the pinned revision ${String(receiptCommit).slice(0, 8)}, so the pinned receipt still describes the certification base`
      )
      reasons.push(...reproductionProblems)
    }

    // An id with no evidence at all is bound to no commit. An id that still
    // rests on its pinned receipt is bound to the pinned revision, and an id
    // that was reproduced here is bound to the certification base.
    const hasEvidence = titles.length > 0 || executionReferences.length > 0
    const boundCommit = !hasEvidence
      ? null
      : status === CLASS_STATUS.verified
        ? baseHead
        : (receiptCommit ?? pinned)
    const packageInfo: PackageOwner | null =
      primaryPath === null || boundCommit === null
        ? null
        : owningPackage(checkout, boundCommit, primaryPath)
    const blockingGates = GATES.map((gate) => gate.id).filter((gateId) => {
      if (gateId === 'ui-evidence') {
        return titles.some((title) => BROWSER_CONDITION_FILES.has(title.path))
      }
      return true
    })

    const rowReadiness = readiness.get(id) ?? []
    const rowDiscovered = discovered.get(id) ?? []
    const failedFile = citedTestPaths.find((path) => reproduced.get(path)?.status === 'failed')
    const disposition = dispositionFor({
      status,
      hasEvidence: titles.length > 0 || executionReferences.length > 0,
      failedFile,
      rowReadiness,
      rowDiscovered,
      reproduced,
    })

    entries.push({
      id,
      group,
      status,
      disposition,
      evidenceClass,
      commit: boundCommit,
      pinnedCommit: pinned,
      package: packageInfo,
      test: primaryPath === null ? null : { path: primaryPath },
      tests: citedTestPaths,
      classes,
      titles: titles.map((title) => title.name),
      receipts: receiptPaths,
      reasons,
      gaps,
      readiness: rowReadiness,
      discovered: rowDiscovered,
      blockingGates,
    })
  }
  return entries
}

/**
 * The disposition of one row.
 *
 * The disposition describes the row's *evidence* at the frozen candidate. It
 * is not a certification: a row whose evidence passed is still not certified
 * while the manifest does not map it or an external gate is open.
 */
/** The inputs the disposition of one row is read from. */
export interface DispositionInput {
  readonly status: string
  readonly hasEvidence: boolean
  readonly failedFile?: string | null
  readonly rowReadiness?: readonly ReadinessCriterion[]
  readonly rowDiscovered?: readonly DiscoveredQualification[]
  readonly reproduced?: ReadonlyMap<string, Reproduction>
}

export function dispositionFor({
  status,
  hasEvidence,
  failedFile = null,
  rowReadiness = [],
  rowDiscovered = [],
}: DispositionInput): string {
  if (hasEvidence) {
    if (status === CLASS_STATUS.verified) return DISPOSITION.passed
    if (status === CLASS_STATUS.rejected) return DISPOSITION.failed
    if (failedFile !== null) return DISPOSITION.failed
    return DISPOSITION.skipped
  }
  // Lexical search results remain leads even if their test file passed. A
  // passing file does not establish that its assertions cover this unmapped gap.
  const unmentioned = rowDiscovered.flatMap((entry) => entry.unmentioned ?? [])
  if (unmentioned.length > 0) return DISPOSITION.untestable
  const unavailableCriterion = rowReadiness.find(
    (entry) => entry.method?.kind === 'unavailable' || entry.method?.kind === 'not-claimed'
  )
  if (unavailableCriterion !== undefined) return DISPOSITION.unavailable
  const leads = rowDiscovered.flatMap((entry) => entry.leads ?? [])
  if (leads.length > 0) return DISPOSITION.skipped
  return DISPOSITION.untestable
}

/**
 * Exports a clean checkout of one commit into a temporary directory and
 * verifies that the exported tree is exactly that commit's tree.
 */
function exportCleanCheckoutEffect(
  checkout: CertificationCheckout,
  sha: string,
  target: string
): Effect.Effect<
  { expected: number; actual: number; missing: string[]; extra: string[] },
  HostOperationFailure
> {
  return Effect.gen(function* () {
    yield* hostSync(() => mkdirSync(target, { recursive: true }))
    // The archive is binary. It is read as bytes, never as text.
    const archive = yield* hostSync(() =>
      runCommand('git', ['archive', '--format=tar', sha], {
        cwd: checkout.root,
        maxBuffer: 1024 * 1024 * 512,
        encoding: 'buffer',
      })
    )
    const result = yield* hostSync(() =>
      spawnSync('tar', ['-x', '-C', target], {
        input: archive,
        maxBuffer: 1024 * 1024 * 512,
      })
    )
    if (result.error) return yield* failWith(result.error)
    if (result.status !== 0) {
      return yield* failWith(
        new Error(
          `tar could not unpack the ${sha} archive: ${result.stderr?.toString().trim() ?? ''}`
        )
      )
    }
    const expected = (yield* hostSync(() =>
      runCommand('git', ['ls-tree', '-r', '--name-only', sha], {
        cwd: checkout.root,
        maxBuffer: 1024 * 1024 * 64,
      })
    ))
      .split('\n')
      .filter(Boolean)
      .toSorted()
    const actual: string[] = []
    const walkEffect = (
      directory: string,
      prefix: string
    ): Effect.Effect<void, HostOperationFailure> =>
      Effect.gen(function* () {
        const entries = yield* hostSync(() => readdirSync(directory).toSorted())
        for (const name of entries) {
          const absolute = join(directory, name)
          const path = prefix === '' ? name : `${prefix}/${name}`
          const stat = yield* hostSync(() => lstatSync(absolute))
          if (stat.isDirectory()) yield* walkEffect(absolute, path)
          else actual.push(path)
        }
      })
    yield* walkEffect(target, '')
    actual.toSorted()
    const missing = expected.filter((path: string) => !actual.includes(path))
    const extra = actual.filter((path) => !expected.includes(path))
    return { expected: expected.length, actual: actual.length, missing, extra }
  })
}

export function exportCleanCheckout(
  checkout: CertificationCheckout,
  sha: string,
  target: string
): { expected: number; actual: number; missing: string[]; extra: string[] } {
  return runHostSync(exportCleanCheckoutEffect(checkout, sha, target))
}

/**
 * The workspace directories of the repository, read from the root manifest.
 * The workspace globs are `apps/*` and `packages/*`.
 */
function workspaceDirectoriesEffect(root: string): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    const manifestPath = join(root, 'package.json')
    if (!(yield* hostSync(() => existsSync(manifestPath)))) return []
    const parsedResult = yield* Effect.result(
      hostSync((): unknown => JSON.parse(readFileSync(manifestPath, 'utf8')))
    )
    if (Result.isFailure(parsedResult)) return []
    const parsed = parsedResult.success
    const globs = isObject(parsed) && Array.isArray(parsed.workspaces) ? parsed.workspaces : []
    const directories: string[] = []
    for (const glob of globs) {
      if (typeof glob !== 'string' || !glob.endsWith('/*')) continue
      const parent = glob.slice(0, -2)
      const absolute = join(root, parent)
      if (!(yield* hostSync(() => existsSync(absolute)))) continue
      const names = yield* hostSync(() => readdirSync(absolute).toSorted())
      for (const name of names) {
        if (yield* hostSync(() => existsSync(join(absolute, name, 'package.json'))))
          directories.push(`${parent}/${name}`)
      }
    }
    return directories
  })
}

/**
 * Creates one `node_modules` scope in the clean checkout.
 *
 * A third-party entry is a link to the installed tree, so the clean checkout
 * resolves the same pinned dependency without copying it. A workspace package
 * is a link to the checkout's own package directory, so the clean checkout
 * resolves its own source and not the working tree's.
 */
function linkScopeEffect(
  checkoutRoot: string,
  scopeTarget: string,
  sourceScope: string,
  scopeName = '@adea-ai'
): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    const linked: string[] = []
    if (!(yield* hostSync(() => existsSync(sourceScope)))) return linked
    yield* hostSync(() => mkdirSync(scopeTarget, { recursive: true }))
    const names = yield* hostSync(() => readdirSync(sourceScope))
    for (const name of names) {
      const source = join(sourceScope, name)
      const target = join(scopeTarget, name)
      const local = yield* localPackageByNameEffect(checkoutRoot, `${scopeName}/${name}`)
      if (local !== null) {
        yield* hostSync(() =>
          symlinkSync(relative(scopeTarget, join(checkoutRoot, local.directory)), target)
        )
        linked.push(`workspace:${name}`)
        continue
      }
      yield* hostSync(() => symlinkSync(source, target))
    }
    return linked
  })
}

/**
 * Installs the dependency tree into the clean checkout.
 *
 * The root tree and every workspace's own tree are resolved, because Bun
 * resolves a workspace dependency through the depending package's
 * `node_modules`. Third-party dependencies are linked to the installed tree
 * rather than copied, so the run does not duplicate the whole tree; the
 * workspace packages themselves are linked to the checkout's own packages.
 */
function installWorkspaceDependenciesEffect(
  sourceRoot: string,
  checkoutRoot: string
): Effect.Effect<InstalledDependencies, HostOperationFailure> {
  return Effect.gen(function* () {
    const source = join(sourceRoot, 'node_modules')
    if (!(yield* hostSync(() => existsSync(source)))) {
      return { installed: false, reason: 'the repository has no installed node_modules tree' }
    }
    const rootTarget = join(checkoutRoot, 'node_modules')
    yield* hostSync(() => {
      rmSync(rootTarget, { recursive: true, force: true })
      mkdirSync(rootTarget, { recursive: true })
    })
    const linked: string[] = []
    for (const name of yield* hostSync(() => readdirSync(source))) {
      if (name === '@adea-ai') continue
      yield* hostSync(() => symlinkSync(join(source, name), join(rootTarget, name)))
    }
    linked.push(
      ...(yield* linkScopeEffect(
        checkoutRoot,
        join(rootTarget, '@adea-ai'),
        join(source, '@adea-ai')
      ))
    )
    const workspaces: string[] = []
    for (const workspace of yield* workspaceDirectoriesEffect(sourceRoot)) {
      const from = join(sourceRoot, workspace, 'node_modules')
      if (!(yield* hostSync(() => existsSync(from)))) continue
      const to = join(checkoutRoot, workspace, 'node_modules')
      yield* hostSync(() => {
        rmSync(to, { recursive: true, force: true })
        mkdirSync(to, { recursive: true })
      })
      for (const name of yield* hostSync(() => readdirSync(from))) {
        if (name === '@adea-ai') continue
        yield* hostSync(() => symlinkSync(join(from, name), join(to, name)))
      }
      linked.push(
        ...(yield* linkScopeEffect(checkoutRoot, join(to, '@adea-ai'), join(from, '@adea-ai'))).map(
          (entry) => `${workspace}/${entry}`
        )
      )
      workspaces.push(workspace)
    }
    return { installed: true, workspaces: workspaces.length, linked }
  })
}

export function installWorkspaceDependencies(
  sourceRoot: string,
  checkoutRoot: string
): InstalledDependencies {
  return runHostSync(installWorkspaceDependenciesEffect(sourceRoot, checkoutRoot))
}

/**
 * The workspace packages a test file imports at runtime.
 *
 * A type-only import is erased before the test runs, so it needs no built
 * artifact. A value import does, and under Bun's default conditions the
 * package's `import` export points at its built `dist`. A clean checkout has
 * no `dist`, so the packages that a cited test value-imports have to be built
 * from the same pinned commit before the test can run.
 */
export function valueWorkspaceImports(source: string): string[] {
  const names = new Set<string>()
  const statements = /import\s+([\s\S]*?)\s*from\s*['"]([^'"]+)['"]/g
  for (const match of source.matchAll(statements)) {
    const clause = match[1].trim()
    if (clause.startsWith('type ')) continue
    if (clause.startsWith('type{')) continue
    const specifier: string = match[2]
    if (!specifier.startsWith('@adea-ai/')) continue
    names.add(specifier)
  }
  return [...names]
}

/** The local workspace package that declares a package name, with its directory. */
function localPackageByNameEffect(
  checkoutRoot: string,
  name: string
): Effect.Effect<{ directory: string; name: string } | null, HostOperationFailure> {
  return Effect.gen(function* () {
    for (const workspace of yield* workspaceDirectoriesEffect(checkoutRoot)) {
      const manifestPath = join(checkoutRoot, workspace, 'package.json')
      if (!(yield* hostSync(() => existsSync(manifestPath)))) continue
      const parsedResult = yield* Effect.result(
        hostSync((): unknown => JSON.parse(readFileSync(manifestPath, 'utf8')))
      )
      if (Result.isFailure(parsedResult)) continue
      const parsed = parsedResult.success
      if (isObject(parsed) && parsed.name === name) return { directory: workspace, name }
    }
    return null
  })
}

/** The workspace packages a package depends on, by its own manifest. */
function workspaceDependenciesEffect(
  checkoutRoot: string,
  directory: string
): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    const manifestPath = join(checkoutRoot, directory, 'package.json')
    if (!(yield* hostSync(() => existsSync(manifestPath)))) return []
    const parsedResult = yield* Effect.result(
      hostSync((): unknown => JSON.parse(readFileSync(manifestPath, 'utf8')))
    )
    if (Result.isFailure(parsedResult)) return []
    const parsed = parsedResult.success
    const declared: Record<string, unknown> = isObject(parsed)
      ? {
          ...(isObject(parsed.dependencies) ? parsed.dependencies : {}),
          ...(isObject(parsed.devDependencies) ? parsed.devDependencies : {}),
        }
      : {}
    const dependencies: string[] = []
    for (const [name, range] of Object.entries(declared)) {
      if (typeof range !== 'string' || !range.startsWith('workspace:')) continue
      const local = yield* localPackageByNameEffect(checkoutRoot, name)
      if (local !== null) dependencies.push(local.directory)
    }
    return dependencies
  })
}

/**
 * The packages to build, in dependency order, so that a package is always
 * built after the packages it depends on. The transitive workspace
 * dependencies are included, because a package cannot be built before the
 * packages it compiles against.
 */
function buildOrderEffect(
  checkoutRoot: string,
  directories: Iterable<string>
): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    const ordered: string[] = []
    const visitEffect = (
      directory: string,
      stack: string[]
    ): Effect.Effect<void, HostOperationFailure> =>
      Effect.gen(function* () {
        if (ordered.includes(directory)) return
        if (stack.includes(directory)) return
        for (const dependency of yield* workspaceDependenciesEffect(checkoutRoot, directory)) {
          yield* visitEffect(dependency, [...stack, directory])
        }
        ordered.push(directory)
      })
    for (const directory of [...directories].toSorted()) yield* visitEffect(directory, [])
    return ordered
  })
}

/**
 * Builds workspace packages from the pinned commit.
 *
 * Each package is built with its own `build` script, in dependency order. The
 * build is part of the evidence: a source-class result is only meaningful when
 * the built artifact came from the same commit as the test.
 */
function buildWorkspacePackagesEffect(
  checkoutRoot: string,
  directories: readonly string[],
  timeoutMs = 900_000
): Effect.Effect<JourneyBuild[], HostOperationFailure> {
  return Effect.gen(function* () {
    const results: JourneyBuild[] = []
    for (const directory of directories) {
      const manifestPath = join(checkoutRoot, directory, 'package.json')
      if (!(yield* hostSync(() => existsSync(manifestPath)))) continue
      const parsed: { scripts?: Record<string, string> } = yield* hostSync(() =>
        JSON.parse(readFileSync(manifestPath, 'utf8'))
      )
      const script = parsed?.scripts?.build
      if (typeof script !== 'string' || script.length === 0) {
        results.push({ package: directory, status: 'no-build-script', exitCode: null })
        continue
      }
      const started = Date.now()
      const result = yield* hostSync(() =>
        spawnSync('bun', ['run', 'build'], {
          cwd: join(checkoutRoot, directory),
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024 * 32,
          env: { ...process.env, CI: '1' },
        })
      )
      results.push({
        package: directory,
        status: result.status === 0 ? 'built' : 'failed',
        exitCode: result.status,
        durationMs: Date.now() - started,
        command: `bun run build (cwd ${directory})`,
        stderr: result.status === 0 ? null : (result.stderr ?? '').slice(0, 2000),
      })
      if (result.status !== 0) break
    }
    return results
  })
}

function buildWorkspacePackages(
  checkoutRoot: string,
  directories: readonly string[],
  timeoutMs = 900_000
): JourneyBuild[] {
  return runHostSync(buildWorkspacePackagesEffect(checkoutRoot, directories, timeoutMs))
}

/**
 * The packages a lane has to build, derived from the runtime imports of its
 * test files. A test file that value-imports a workspace package needs that
 * package's built artifact.
 */
function requiredBuildsEffect(
  checkoutRoot: string,
  files: readonly string[]
): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    const specifiers = new Set<string>()
    for (const file of files) {
      const absolute = join(checkoutRoot, file)
      if (!(yield* hostSync(() => existsSync(absolute)))) continue
      const content = yield* hostSync(() => readFileSync(absolute, 'utf8'))
      for (const specifier of valueWorkspaceImports(content)) {
        specifiers.add(specifier)
      }
    }
    const directories = new Set<string>()
    for (const specifier of specifiers) {
      const root = specifier.split('/').slice(0, 2).join('/')
      const local = yield* localPackageByNameEffect(checkoutRoot, root)
      if (local === null) continue
      directories.add(local.directory)
    }
    return yield* buildOrderEffect(checkoutRoot, directories)
  })
}

export function requiredBuilds(checkoutRoot: string, files: readonly string[]): string[] {
  return runHostSync(requiredBuildsEffect(checkoutRoot, files))
}

/**
 * Runs the cited non-UI tests in a clean checkout of the certification base.
 *
 * Each file runs on its own so that one failure cannot hide the rest, and the
 * JUnit document of each run is parsed for the declared titles. A file whose
 * declared titles all pass is recorded as verified; anything else keeps its
 * failure.
 */
/** A successful process with real passing testcases is the only passing execution. */
/** Preserve the owning package's native Bun preload and export condition. */
function testRuntimeArgumentsEffect(
  checkoutRoot: string,
  file: string
): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    let directory = dirname(join(checkoutRoot, file))
    while (directory === checkoutRoot || directory.startsWith(checkoutRoot + sep)) {
      const path = join(directory, 'package.json')
      if (yield* hostSync(() => existsSync(path))) {
        const manifest: { scripts?: Record<string, string> } = yield* hostSync(() =>
          JSON.parse(readFileSync(path, 'utf8'))
        )
        const script = manifest.scripts?.test ?? ''
        const args: string[] = []
        const condition = /--conditions(?:=|\s+)([A-Za-z0-9_-]+)/.exec(script)?.[1]
        if (condition) args.push(`--conditions=${condition}`)
        const preload = /--preload(?:=|\s+)([^\s]+)/.exec(script)?.[1]
        if (preload) {
          // A package specifier (the shared `@adea-ai/ui/testing/solid-transform`) resolves through the
          // candidate's own install, so it still has to land inside the pinned checkout.
          const resolved =
            preload.startsWith('.') || isAbsolute(preload)
              ? resolve(directory, preload)
              : yield* hostSync(() => createRequire(path).resolve(preload))
          if (
            !resolved.startsWith(checkoutRoot + sep) ||
            !(yield* hostSync(() => existsSync(resolved)))
          )
            return yield* failWith(
              new Error('the native test preload is not in the pinned candidate')
            )
          args.push('--preload', resolved)
        }
        return args
      }
      directory = dirname(directory)
    }
    return []
  })
}

export function testRuntimeArguments(checkoutRoot: string, file: string): string[] {
  return runHostSync(testRuntimeArgumentsEffect(checkoutRoot, file))
}

export function testExecutionStatus(result: CommandResult, parsed: JunitReceipt | null): string {
  if (result.error || result.signal || result.status !== 0) return 'failed'
  if (parsed === null || (parsed.passCount === 0 && parsed.failCount === 0)) return 'skipped'
  return parsed.failCount === 0 && parsed.passCount > 0 ? 'passed' : 'failed'
}

/** Skipped files and failed packed consumers cannot be summarized as a passing journey. */
export function journeyStatus(
  results: readonly JourneyTestResult[],
  consumers: readonly JourneyConsumer[] = []
): string {
  return results.length > 0 &&
    results.every((result) => result.status === 'passed') &&
    !consumers.some((consumer) => consumer.status === 'failed')
    ? 'passed'
    : 'failed'
}

/** The inputs one clean-checkout journey runs with. */
export interface CleanCheckoutJourneyOptions {
  readonly checkout: CertificationCheckout
  readonly baseHead: string
  readonly files: readonly string[]
  readonly sourceRoot: string
  readonly kind?: string
  readonly conditions?: string | null
  readonly timeoutMs?: number
  readonly execute?: JourneyExecutor
  readonly buildPackages?: (checkoutRoot: string, directories: readonly string[]) => JourneyBuild[]
  readonly consumePackage?: typeof runPackageConsumerJourney
}

function runCleanCheckoutJourneyEffect({
  checkout,
  baseHead,
  files,
  sourceRoot,
  kind = 'clean-checkout',
  conditions = null,
  timeoutMs = 300_000,
  execute = spawnSync,
  buildPackages = buildWorkspacePackages,
  consumePackage = runPackageConsumerJourney,
}: CleanCheckoutJourneyOptions): Effect.Effect<Journey, HostOperationFailure> {
  return Effect.scoped(
    Effect.gen(function* () {
      const scratch = yield* Effect.acquireRelease(
        hostSync(() => mkdtempSync(join(tmpdir(), 'adea-certification-checkout-'))),
        (dir) => hostSync(() => rmSync(dir, { recursive: true, force: true })).pipe(Effect.orDie)
      )
      const checkoutRoot = join(scratch, 'checkout')
      const junitRoot = join(scratch, 'junit')
      yield* hostSync(() => mkdirSync(junitRoot, { recursive: true }))
      const results: JourneyTestResult[] = []
      const exported = yield* exportCleanCheckoutEffect(checkout, baseHead, checkoutRoot)
      if (exported.missing.length > 0 || exported.extra.length > 0) {
        return {
          kind: 'clean-checkout',
          status: 'failed',
          command: `git archive --format=tar ${baseHead}`,
          exitCode: null,
          checkout: checkoutRoot,
          results,
          reason: 'the exported tree does not match the pinned commit',
          detail: { missing: exported.missing.slice(0, 20), extra: exported.extra.slice(0, 20) },
        }
      }
      const dependencies = yield* installWorkspaceDependenciesEffect(sourceRoot, checkoutRoot)
      const builds = yield* requiredBuildsEffect(checkoutRoot, files)
      const buildResults =
        builds.length === 0 ? [] : yield* hostSync(() => buildPackages(checkoutRoot, builds))
      const buildFailure = buildResults.find((result) => result.status === 'failed')
      if (buildFailure !== undefined) {
        return {
          kind: 'clean-checkout',
          status: 'failed',
          command: `git archive --format=tar ${baseHead}`,
          exitCode: buildFailure.exitCode,
          checkout: checkoutRoot,
          dependencies,
          builds: buildResults,
          results,
          reason: `the pinned package ${buildFailure.package} could not be built in the clean checkout`,
        }
      }
      // Every package the lane built is also packed and installed into a
      // consumer, so the evidence rests on an artifact a consumer can install,
      // not only on a build that happened to succeed.
      const consumers: JourneyConsumer[] = []
      for (const directory of builds) {
        const manifestPath = join(checkoutRoot, directory, 'package.json')
        if (!(yield* hostSync(() => existsSync(manifestPath)))) continue
        const declared = yield* hostSync(() => JSON.parse(readFileSync(manifestPath, 'utf8')))
        consumers.push(
          yield* hostSync(() =>
            consumePackage({
              packageRoot: join(checkoutRoot, directory),
              packagePath: directory,
              declared,
            })
          )
        )
      }
      for (const file of files) {
        const junitFile = join(junitRoot, `${file.replace(/[^a-zA-Z0-9.-]/g, '__')}.xml`)
        const nativeArguments = yield* testRuntimeArgumentsEffect(checkoutRoot, file)
        const conditionFlag =
          conditions === null
            ? nativeArguments
            : [
                ...nativeArguments.filter((arg) => !arg.startsWith('--conditions=')),
                `--conditions=${conditions}`,
              ]
        const command = `bun test ${conditionFlag.join(' ')} ${file} --reporter=junit --reporter-outfile=${junitFile}`
        const started = process.hrtime.bigint()
        const result = yield* hostSync(() =>
          execute(
            'bun',
            ['test', ...conditionFlag, file, '--reporter=junit', `--reporter-outfile=${junitFile}`],
            {
              cwd: checkoutRoot,
              encoding: 'utf8',
              timeout: timeoutMs,
              maxBuffer: 1024 * 1024 * 32,
              env: { ...process.env, CI: '1' },
            }
          )
        )
        const durationMs = Number(process.hrtime.bigint() - started) / 1_000_000
        const junit = (yield* hostSync(() => existsSync(junitFile)))
          ? yield* hostSync(() => readFileSync(junitFile, 'utf8'))
          : null
        const parsed = junit === null ? null : parseJunit(junit)
        const passCount = parsed?.passCount ?? 0
        const failCount = parsed?.failCount ?? 0
        const timeouts = (
          String(result.stderr ?? '').match(/this test timed out after \d+ms/g) ?? []
        ).length
        results.push({
          file,
          command,
          exitCode: result.status,
          status: testExecutionStatus(result, parsed),
          pass: passCount,
          fail: failCount,
          timeouts,
          durationMs: Math.round(durationMs),
          passing:
            parsed === null ? [] : [...parsed.passed].filter((title) => !parsed.failed.has(title)),
          failed: parsed === null ? [] : [...parsed.failed],
          stderr: result.status === 0 ? null : String(result.stderr ?? '').slice(0, 2000),
        })
      }
      const failed = results.filter((result) => result.status !== 'passed')
      const failedConsumers = consumers.filter((consumer) => consumer.status === 'failed')
      const skipped = results.filter((result) => result.status === 'skipped')
      return {
        kind,
        status: journeyStatus(results, consumers),
        command: `git archive --format=tar ${baseHead}`,
        exitCode: journeyStatus(results, consumers) === 'passed' ? 0 : 1,
        checkout: checkoutRoot,
        conditions,
        dependencies,
        builds: buildResults,
        consumers,
        results,
        skipped: skipped.length,
        reason:
          journeyStatus(results, consumers) === 'passed'
            ? null
            : `${failed.length} of ${results.length} files did not pass in the clean checkout; ${failedConsumers.length} consumer checks failed` +
              (skipped.length > 0
                ? `; ${skipped.length} file(s) did not run under this runner`
                : ''),
      }
    })
  )
}

export function runCleanCheckoutJourney(options: CleanCheckoutJourneyOptions): Journey {
  return runHostSync(runCleanCheckoutJourneyEffect(options))
}

/**
 * The files under a directory, relative to it, sorted.
 *
 * The package-consumer check uses it for a wildcard export, where the target
 * is a pattern rather than a file.
 */
function matchingFilesEffect(
  root: string,
  prefix = ''
): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    const files: string[] = []
    if (!(yield* hostSync(() => existsSync(root)))) return files
    const names = yield* hostSync(() => readdirSync(root).toSorted())
    for (const name of names) {
      const absolute = join(root, name)
      const path = prefix === '' ? name : `${prefix}/${name}`
      if ((yield* hostSync(() => lstatSync(absolute))).isDirectory())
        files.push(...(yield* matchingFilesEffect(absolute, path)))
      else files.push(path)
    }
    return files.toSorted()
  })
}

/**
 * Runs the package-consumer journey for one package.
 *
 * The package is packed from the pinned tree and installed into a temporary
 * consumer project. The consumer then checks that the installed artifact
 * carries the name and version the pinned tree declares and that every export
 * target it declares is present. A package that needs a build step to become
 * importable is reported as such; it is not imported.
 */
/** The inputs one package-consumer journey runs with. */
export interface PackageConsumerJourneyOptions {
  readonly packageRoot: string
  readonly packagePath: string
  readonly declared: DeclaredPackage
  readonly timeoutMs?: number
  readonly execute?: JourneyExecutor
}

function runPackageConsumerJourneyEffect({
  packageRoot,
  packagePath,
  declared,
  timeoutMs = 300_000,
  execute = spawnSync,
}: PackageConsumerJourneyOptions): Effect.Effect<JourneyConsumer, HostOperationFailure> {
  return Effect.scoped(
    Effect.gen(function* () {
      const scratch = yield* Effect.acquireRelease(
        hostSync(() => mkdtempSync(join(tmpdir(), 'adea-certification-consumer-'))),
        (dir) => hostSync(() => rmSync(dir, { recursive: true, force: true })).pipe(Effect.orDie)
      )
      const consumerRoot = join(scratch, 'consumer')
      yield* hostSync(() => mkdirSync(consumerRoot, { recursive: true }))
      const pack = yield* hostSync(() =>
        execute('bun', ['pm', 'pack', '--destination', scratch], {
          cwd: packageRoot,
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024 * 16,
        })
      )
      if (pack.error || pack.status !== 0) {
        return {
          kind: 'package-consumer',
          package: packagePath,
          status: 'failed',
          command: `bun pm pack --destination <tmp> (cwd ${packagePath})`,
          exitCode: pack.status ?? null,
          reason: `the package could not be packed: ${
            String(pack.stderr ?? '')
              .trim()
              .split('\n')[0] ?? 'unknown error'
          }`,
        }
      }
      const tarballs = (yield* hostSync(() => readdirSync(scratch))).filter((name) =>
        name.endsWith('.tgz')
      )
      if (tarballs.length === 0) {
        return {
          kind: 'package-consumer',
          package: packagePath,
          status: 'failed',
          command: 'bun pm pack --destination <tmp>',
          exitCode: null,
          reason: 'the package produced no tarball',
        }
      }
      const tarball = join(scratch, tarballs[0])
      const digest = sha256Hex(yield* hostSync(() => readFileSync(tarball)))
      // A package that depends on another workspace package declares a
      // `workspace:` range. That range only resolves inside the workspace, so
      // the packed artifact cannot be installed by an outside consumer. This is
      // a property of the package, not a failure of the lane, and it is
      // recorded as such.
      const declaredDependencies = { ...declared.dependencies, ...declared.devDependencies }
      const workspaceRanges = Object.entries(declaredDependencies)
        .filter(([, range]) => typeof range === 'string' && range.startsWith('workspace:'))
        .map(([name]) => name)
      if (workspaceRanges.length > 0) {
        return {
          kind: 'package-consumer',
          package: packagePath,
          status: 'workspace-only',
          command: `bun pm pack --destination <tmp> (packed ${declared.name}@${declared.version})`,
          exitCode: 0,
          artifactDigest: digest,
          declared: { name: declared.name, version: declared.version },
          workspaceRanges,
          reason: `the package declares ${workspaceRanges.join(' ')} and is consumed inside the workspace, not by an outside consumer`,
        }
      }
      yield* hostSync(() =>
        writeFileSync(
          join(consumerRoot, 'package.json'),
          `${JSON.stringify({ name: 'adea-certification-consumer', private: true, version: '0.0.0' }, null, 2)}\n`
        )
      )
      const install = yield* hostSync(() =>
        execute('bun', ['add', tarball], {
          cwd: consumerRoot,
          encoding: 'utf8',
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024 * 16,
        })
      )
      if (install.error || install.status !== 0) {
        return {
          kind: 'package-consumer',
          package: packagePath,
          status: 'failed',
          command: `bun add <packed ${declared.name}>`,
          exitCode: install.status ?? null,
          artifactDigest: digest,
          reason: `the consumer could not install the packed artifact: ${
            String(install.stderr ?? '')
              .trim()
              .split('\n')[0] ?? 'unknown error'
          }`,
        }
      }
      const installedManifestPath = join(
        consumerRoot,
        'node_modules',
        declared.name,
        'package.json'
      )
      if (!(yield* hostSync(() => existsSync(installedManifestPath)))) {
        return {
          kind: 'package-consumer',
          package: packagePath,
          status: 'failed',
          command: `bun add <packed ${declared.name}>`,
          exitCode: install.status,
          artifactDigest: digest,
          reason: 'the installed artifact has no package.json',
        }
      }
      const installed: { name: string; version: string } = yield* hostSync(() =>
        JSON.parse(readFileSync(installedManifestPath, 'utf8'))
      )
      const problems: string[] = []
      if (installed.name !== declared.name) {
        problems.push(`the installed package is named ${installed.name}, not ${declared.name}`)
      }
      if (installed.version !== declared.version) {
        problems.push(
          `the installed package is version ${installed.version}, not ${declared.version} as declared in the pinned tree`
        )
      }
      const exports = isObject(declared.exports) ? declared.exports : {}
      for (const [subpath, target] of Object.entries(exports)) {
        const candidates = isObject(target) ? Object.values(target) : [target]
        for (const candidate of candidates) {
          if (typeof candidate !== 'string') continue
          const relativePath = candidate.replace(/^\.\//, '')
          const installedFile = join(consumerRoot, 'node_modules', declared.name, relativePath)
          if (relativePath.includes('*')) {
            // A wildcard export names a pattern, not a file. The pattern has to
            // match at least one file in the packed artifact.
            const pattern = new RegExp(
              `^${relativePath
                .split('*')
                .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                .join('[^/]*')}$`
            )
            const matches = (yield* matchingFilesEffect(
              join(consumerRoot, 'node_modules', declared.name)
            )).filter((file) => pattern.test(file))
            if (matches.length === 0) {
              problems.push(
                `the export ${subpath} names the pattern ${relativePath}, which the packed artifact does not satisfy`
              )
            }
            continue
          }
          if (!(yield* hostSync(() => existsSync(installedFile)))) {
            problems.push(
              `the export ${subpath} names ${relativePath}, which the packed artifact does not contain`
            )
          }
        }
      }
      return {
        kind: 'package-consumer',
        package: packagePath,
        status: problems.length === 0 ? 'passed' : 'failed',
        command: `bun pm pack --destination <tmp> && bun add <tarball> (consumer asserts ${declared.name}@${declared.version})`,
        exitCode: problems.length === 0 ? install.status : 1,
        artifactDigest: digest,
        declared: { name: declared.name, version: declared.version },
        installed: { name: installed.name, version: installed.version },
        problems,
        reason: problems.length === 0 ? null : problems.join('; '),
      }
    })
  )
}

export function runPackageConsumerJourney(options: PackageConsumerJourneyOptions): JourneyConsumer {
  return runHostSync(runPackageConsumerJourneyEffect(options))
}

/**
 * The readiness criteria that name an id.
 *
 * The #1224 readiness inventory states, for each of its criteria, which
 * acceptance ids and requirement ids the criterion comes from. That mapping is
 * the reviewed input; this runner only reads it.
 */
export function readinessCriteriaForId(
  criteria: readonly ReadinessCriterion[] | null | undefined,
  id: string
): ReadinessCriterion[] {
  const number = id.startsWith('REQ-') ? id.slice(4) : id.slice(1)
  // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - pattern built from a repo constant or escaped value, anchored; not attacker input
  const pattern = new RegExp(`(^|[^A-Z0-9])(A${number}|REQ[- ]?0*${number})([^0-9]|$)`, 'i')
  return (criteria ?? []).filter((criterion) => pattern.test(criterion.source ?? ''))
}

/**
 * The files at a revision that match a readiness presence probe.
 *
 * The semantics are the ones the merged readiness script uses: a `git grep`
 * over the probe's paths at the revision, with an optional path filter and an
 * optional test-file filter. A pattern that matches nothing is a result, not
 * an error.
 */
function probeFilesEffect(
  revision: string,
  probe: ReadinessProbe,
  cwd: string
): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    let files: string[]
    const pathPattern = probe.pathPattern
    if (pathPattern) {
      const listed = yield* hostSync(() =>
        runCommand('git', ['ls-tree', '-r', '--name-only', revision, '--', ...probe.paths], {
          cwd,
          maxBuffer: 1024 * 1024 * 64,
        })
      )
      files = listed
        .split('\n')
        .filter(Boolean)
        // nosemgrep: javascript.lang.security.audit.detect-non-literal-regexp.detect-non-literal-regexp - pattern built from a repo constant or escaped value, anchored; not attacker input
        .filter((path: string) => new RegExp(pathPattern, 'i').test(path))
    } else {
      const args = ['grep', '-l', '-I', '-E', '-e', probe.pattern]
      if (probe.ignoreCase) args.push('-i')
      args.push(revision, '--', ...probe.paths)
      const grep = yield* hostSync(() =>
        spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 1024 * 1024 * 64 })
      )
      if (grep.error) return yield* failWith(grep.error)
      if (grep.status !== 0 && grep.status !== 1) {
        return yield* failWith(new Error(`git grep failed at ${revision}: ${grep.stderr ?? ''}`))
      }
      files = (grep.stdout ?? '')
        .split('\n')
        .filter(Boolean)
        .map((line) => line.slice(revision.length + 1))
    }
    if (probe.testFilesOnly) files = files.filter((path) => TEST_FILE.test(path))
    return [...new Set(files)].toSorted()
  })
}

export function probeFiles(revision: string, probe: ReadinessProbe, cwd: string): string[] {
  return runHostSync(probeFilesEffect(revision, probe, cwd))
}

/**
 * Executes the readiness presence probes at the frozen candidate.
 *
 * A presence probe is a search, not a proof: it shows that an identifier is
 * or is not in product source at that commit. The result is reported per
 * criterion so that a row the readiness record names carries a source
 * qualification bound to the candidate.
 */
/** The readiness probes to execute, and the revision they are read at. */
export interface ReadinessProbeExecution {
  readonly criteria: readonly ReadinessCriterion[] | undefined
  readonly probes: Readonly<Record<string, ReadinessProbe>> | undefined
  readonly revision: string
  readonly cwd: string
}

function executeReadinessProbes({
  criteria,
  probes,
  revision,
  cwd,
}: ReadinessProbeExecution): ReadinessProbeResult[] {
  const results: ReadinessProbeResult[] = []
  for (const criterion of criteria ?? []) {
    if (criterion.method?.kind !== 'presence') continue
    const executions: {
      probe: string
      count: number
      files: string[]
      status: string
    }[] = []
    for (const name of criterion.method.probes ?? []) {
      const probe = probes?.[name]
      if (probe === undefined) continue
      const files = probeFiles(revision, probe, cwd)
      executions.push({
        probe: name,
        count: files.length,
        files: files.slice(0, 10),
        status: files.length > 0 ? 'present' : 'absent',
      })
    }
    if (executions.length === 0) continue
    results.push({
      criterion: criterion.id,
      category: criterion.category,
      revision,
      status: executions.some((entry) => entry.count > 0) ? 'present' : 'absent',
      probes: executions,
    })
  }
  return results
}

/**
 * Words that carry no subject in a gap sentence and would only widen a search.
 */
const STOP_WORDS = new Set([
  'about',
  'assert',
  'asserts',
  'covered',
  'covers',
  'exercised',
  'exists',
  'test',
  'tested',
  'tests',
  'verified',
  'verifies',
  'after',
  'again',
  'against',
  'along',
  'already',
  'another',
  'asserted',
  'before',
  'being',
  'between',
  'both',
  'cannot',
  'could',
  'does',
  'done',
  'during',
  'each',
  'either',
  'else',
  'enough',
  'every',
  'from',
  'further',
  'have',
  'having',
  'here',
  'however',
  'into',
  'itself',
  'just',
  'like',
  'made',
  'make',
  'many',
  'more',
  'most',
  'much',
  'must',
  'near',
  'never',
  'next',
  'none',
  'only',
  'other',
  'over',
  'own',
  'same',
  'shall',
  'should',
  'since',
  'some',
  'such',
  'than',
  'that',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'those',
  'through',
  'under',
  'until',
  'very',
  'were',
  'what',
  'when',
  'where',
  'which',
  'while',
  'with',
  'within',
  'without',
  'would',
])

/**
 * The content words of a gap sentence.
 *
 * The words are the subject of the gap: what the gap says is not tested. A
 * word of fewer than five characters carries too little to search on, and a
 * stop word carries no subject at all.
 */
export function gapTokens(text: unknown): string[] {
  if (typeof text !== 'string') return []
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length >= 5 && !STOP_WORDS.has(word))
  return [...new Set(words)]
}

/**
 * The test files at a revision whose content mentions a term.
 *
 * The search is a fixed-string search over the whole tree, so it also matches
 * a term inside a title, a comment or a fixture. A term that matches nothing
 * is a result, not an error.
 */
function filesMentioningEffect(
  revision: string,
  term: string,
  cwd: string
): Effect.Effect<string[], HostOperationFailure> {
  return Effect.gen(function* () {
    const grep = yield* hostSync(() =>
      spawnSync('git', ['grep', '-l', '-I', '-i', '-F', '-e', term, revision], {
        cwd,
        encoding: 'utf8',
        maxBuffer: 1024 * 1024 * 64,
      })
    )
    if (grep.error) return yield* failWith(grep.error)
    if (grep.status !== 0 && grep.status !== 1) return []
    return (grep.stdout ?? '')
      .split('\n')
      .filter(Boolean)
      .map((line) => line.slice(revision.length + 1))
      .filter((path) => TEST_FILE.test(path))
  })
}

/**
 * The available qualifications for one gap at a revision.
 *
 * Lexical matches are discovery leads only; they do not qualify or certify a gap.
 * Matching words identify files for semantic review. A word is distinctive when it is rare in the repository's
 * test files: a word that matches a large share of them carries no subject
 * ("tested", "source", "merged") and would only make the search miss. The
 * rule is self-calibrating, so it needs no hand-written word list, and it
 * reports the words it discarded, so a row can say exactly what was searched.
 */
/** The gaps to discover qualifications for, at a revision, with a per-run mention cache. */
export interface QualificationDiscovery {
  readonly gaps: readonly string[] | undefined
  readonly revision: string
  readonly cwd: string
  readonly cache?: Map<string, string[]>
}

function discoverQualificationsEffect({
  gaps,
  revision,
  cwd,
  cache = new Map(),
}: QualificationDiscovery): Effect.Effect<DiscoveredQualification[], HostOperationFailure> {
  const mentionsEffect = (term: string): Effect.Effect<string[], HostOperationFailure> =>
    Effect.gen(function* () {
      if (!cache.has(term)) cache.set(term, yield* filesMentioningEffect(revision, term, cwd))
      return cache.get(term) ?? []
    })
  return Effect.gen(function* () {
    const found: DiscoveredQualification[] = []
    for (const gap of gaps ?? []) {
      const tokens = gapTokens(gap)
      if (tokens.length === 0) {
        found.push({ gap, tokens: [], subject: null, leads: [], unmentioned: [] })
        continue
      }
      const perToken: { token: string; files: string[] }[] = []
      for (const token of tokens) {
        perToken.push({ token, files: yield* mentionsEffect(token) })
      }
      // The subject of the gap is its rarest content word: the word the fewest
      // test files mention. A file that mentions it is a lead, and the score
      // says how many of the gap's other words it also mentions.
      const subject = perToken.toSorted((left, right) => left.files.length - right.files.length)[0]
      const scores = new Map<string, number>()
      for (const entry of perToken) {
        for (const file of entry.files) scores.set(file, (scores.get(file) ?? 0) + 1)
      }
      const leads = [...scores.entries()]
        .map(([file, score]) => ({
          file,
          score,
          tokens: perToken.filter((e) => e.files.includes(file)).map((e) => e.token),
          ...leadLane(file),
        }))
        .toSorted((left, right) => right.score - left.score || left.file.localeCompare(right.file))
        .slice(0, 8)
      found.push({
        gap,
        tokens,
        subject: subject.token,
        subjectMatches: subject.files.length,
        leads,
        // A subject word that no test file mentions is the strongest form of the
        // gap: the behaviour has no trace in the repository at all.
        unmentioned: subject.files.length === 0 ? [subject.token] : [],
      })
    }
    return found
  })
}

export function discoverQualifications(options: QualificationDiscovery): DiscoveredQualification[] {
  return runHostSync(discoverQualificationsEffect(options))
}

/**
 * How a discovered file can be run.
 *
 * The runner only runs what Bun's own test runner can run. A Playwright
 * specification, a fixture module and a script that needs the repository's
 * git history are not Bun test files, and running them with `bun test` would
 * report a lane mismatch as a behaviour failure.
 */
/**
 * The lane a discovered lead belongs to, and the reason when no lane can run
 * it. The inventory names the lane so a row can say why its lead was not run.
 */
export function leadLane(file: string): { lane: string; laneReason: string | null } {
  if (!classifyRunnable(file).runnable) {
    return { lane: 'not-runnable', laneReason: classifyRunnable(file).reason }
  }
  if (BROWSER_CONDITION_FILES.has(file)) {
    return { lane: 'browser-condition', laneReason: null }
  }
  if (classForTestPath(file) === CLASS.disposableIntegration) {
    return { lane: 'disposable-integration', laneReason: null }
  }
  return { lane: 'source', laneReason: null }
}

export function classifyRunnable(file: string): { runnable: boolean; reason: string | null } {
  if (/(^|\/)e2e\//.test(file) || /\.spec\.[cm]?[jt]sx?$/.test(file)) {
    return { runnable: false, reason: 'a Playwright specification, run by the E2E runner' }
  }
  if (/(^|\/)(fixtures?|helpers?|__fixtures__)\//.test(file)) {
    return { runnable: false, reason: 'a fixture or helper module, not a test file' }
  }
  if (!/\.test\.[cm]?[jt]sx?$/.test(file)) {
    return { runnable: false, reason: 'not a Bun test file' }
  }
  if (file.startsWith('scripts/')) {
    return {
      runnable: false,
      reason: 'a script lane test, run by the repository script lane, not by this runner',
    }
  }
  return { runnable: true, reason: null }
}

/** The cited test files of the non-UI lane, with their declared titles. */
export function nonUiLane(
  entries: readonly CertificationRow[]
): { path: string; titles: string[] }[] {
  const files = new Map<string, { path: string; titles: Set<string> }>()
  for (const entry of entries) {
    for (const path of entry.tests ?? (entry.test === null ? [] : [entry.test.path])) {
      if (BROWSER_CONDITION_FILES.has(path)) continue
      if (classForTestPath(path) === CLASS.disposableIntegration) continue
      const existing = files.get(path) ?? { path, titles: new Set() }
      for (const title of entry.titles) existing.titles.add(title)
      files.set(path, existing)
    }
  }
  return [...files.values()]
    .map((file) => ({ path: file.path, titles: [...file.titles] }))
    .toSorted((left, right) => left.path.localeCompare(right.path))
}

/**
 * The cited test files that need the browser export condition.
 *
 * These are unit tests of page modules under the browser condition. They need
 * no browser process and no rendered surface, so they are a test-only
 * qualification and not the UI evidence itself. The UI evidence gate stays
 * open for them.
 */
export function browserConditionLane(entries: readonly CertificationRow[]): string[] {
  const files = new Set<string>()
  for (const entry of entries) {
    for (const path of entry.tests ?? (entry.test === null ? [] : [entry.test.path])) {
      if (BROWSER_CONDITION_FILES.has(path)) files.add(path)
    }
  }
  return [...files].toSorted()
}

/** The cited test files that need a local database. */
export function disposableLane(entries: readonly CertificationRow[]): string[] {
  const files = new Set<string>()
  for (const entry of entries) {
    for (const path of entry.tests ?? (entry.test === null ? [] : [entry.test.path])) {
      if (classForTestPath(path) !== CLASS.disposableIntegration) continue
      files.add(path)
    }
  }
  return [...files].toSorted()
}

/**
 * A database URL that names a loopback host. Anything else is refused: a
 * disposable lane must never reach a shared or production database.
 */
export function isLoopbackDatabaseUrl(url: unknown): boolean {
  if (typeof url !== 'string' || url.length === 0) return false
  const match = /^[a-zA-Z0-9+.-]+:\/\/(?:[^@/]*@)?([^:/?#]+)(?::\d+)?/.exec(url)
  if (match === null) return false
  const host = match[1]
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

/**
 * Runs the cited database-backed tests against a disposable local database.
 *
 * The lane never touches a shared or production database: the URL must name a
 * loopback host, and the same guard the repository's own test lane uses
 * refuses anything else.
 */
/** The inputs the disposable database lane runs with. */
export interface DisposableIntegrationJourneyOptions {
  readonly checkout: CertificationCheckout
  readonly baseHead: string
  readonly files: readonly string[]
  readonly databaseUrl: string
  readonly databaseMigrationUrl?: string | null
  readonly timeoutMs?: number
  readonly execute?: JourneyExecutor
  readonly buildPackages?: (checkoutRoot: string, directories: readonly string[]) => JourneyBuild[]
}

function runDisposableIntegrationJourneyEffect({
  checkout,
  baseHead,
  files,
  databaseUrl,
  databaseMigrationUrl,
  timeoutMs = 600_000,
  execute = spawnSync,
  buildPackages = buildWorkspacePackages,
}: DisposableIntegrationJourneyOptions): Effect.Effect<Journey, HostOperationFailure> {
  return Effect.scoped(
    Effect.gen(function* () {
      if (files.length === 0) {
        return {
          kind: 'disposable-integration',
          status: 'not-required',
          command: null,
          exitCode: null,
          results: [],
          reason: 'no cited test needs a local database',
        }
      }
      if (!isLoopbackDatabaseUrl(databaseUrl)) {
        return {
          kind: 'disposable-integration',
          status: 'unavailable',
          command: null,
          exitCode: null,
          results: [],
          reason:
            'no disposable local database was supplied, and only a loopback database may be used for this lane',
        }
      }
      const scratch = yield* Effect.acquireRelease(
        hostSync(() => mkdtempSync(join(tmpdir(), 'adea-certification-disposable-'))),
        (dir) => hostSync(() => rmSync(dir, { recursive: true, force: true })).pipe(Effect.orDie)
      )
      const checkoutRoot = join(scratch, 'checkout')
      const junitRoot = join(scratch, 'junit')
      yield* hostSync(() => mkdirSync(junitRoot, { recursive: true }))
      const results: JourneyTestResult[] = []
      yield* exportCleanCheckoutEffect(checkout, baseHead, checkoutRoot)
      yield* installWorkspaceDependenciesEffect(checkout.root, checkoutRoot)
      const builds = yield* requiredBuildsEffect(checkoutRoot, files)
      const buildResults =
        builds.length === 0 ? [] : yield* hostSync(() => buildPackages(checkoutRoot, builds))
      const buildFailure = buildResults.find((result) => result.status === 'failed')
      if (buildFailure !== undefined) {
        return {
          kind: 'disposable-integration',
          status: 'failed',
          command: null,
          exitCode: buildFailure.exitCode,
          builds: buildResults,
          results: [],
          reason: `the pinned package ${buildFailure.package} could not be built in the clean checkout`,
        }
      }
      for (const file of files) {
        const junitFile = join(junitRoot, `${file.replace(/[^a-zA-Z0-9.-]/g, '__')}.xml`)
        const command = `bun test --conditions=react-server --timeout 120000 ${file} --reporter=junit --reporter-outfile=${junitFile}`
        const started = process.hrtime.bigint()
        const result = yield* hostSync(() =>
          execute(
            'bun',
            [
              'test',
              '--conditions=react-server',
              '--timeout',
              '120000',
              file,
              '--reporter=junit',
              `--reporter-outfile=${junitFile}`,
            ],
            {
              cwd: checkoutRoot,
              encoding: 'utf8',
              timeout: timeoutMs,
              maxBuffer: 1024 * 1024 * 32,
              env: {
                ...process.env,
                CI: '1',
                DATABASE_URL: databaseUrl,
                DATABASE_URL_UNPOOLED: databaseUrl,
                ...(databaseMigrationUrl ? { DATABASE_MIGRATION_URL: databaseMigrationUrl } : {}),
              },
            }
          )
        )
        const durationMs = Number(process.hrtime.bigint() - started) / 1_000_000
        const junit = (yield* hostSync(() => existsSync(junitFile)))
          ? yield* hostSync(() => readFileSync(junitFile, 'utf8'))
          : null
        const parsed = junit === null ? null : parseJunit(junit)
        const passCount = parsed?.passCount ?? 0
        const failCount = parsed?.failCount ?? 0
        const timeouts = (
          String(result.stderr ?? '').match(/this test timed out after \d+ms/g) ?? []
        ).length
        results.push({
          file,
          command,
          exitCode: result.status,
          status: testExecutionStatus(result, parsed),
          pass: passCount,
          fail: failCount,
          timeouts,
          durationMs: Math.round(durationMs),
          passing:
            parsed === null ? [] : [...parsed.passed].filter((title) => !parsed.failed.has(title)),
          failed: parsed === null ? [] : [...parsed.failed],
          stderr: result.status === 0 ? null : String(result.stderr ?? '').slice(0, 2000),
        })
      }
      const failed = results.filter((result) => result.status !== 'passed')
      return {
        kind: 'disposable-integration',
        status: journeyStatus(results),
        command: `bun test --conditions=react-server <file> (disposable loopback database)`,
        exitCode: journeyStatus(results) === 'passed' ? 0 : 1,
        builds: buildResults,
        results,
        reason:
          failed.length === 0
            ? null
            : `${failed.length} of ${results.length} cited files did not pass against the disposable database`,
      }
    })
  )
}

export function runDisposableIntegrationJourney(
  options: DisposableIntegrationJourneyOptions
): Journey {
  return runHostSync(runDisposableIntegrationJourneyEffect(options))
}

/** Counts by status and by evidence class. */
export function countEntries(entries: readonly CertificationRow[]): {
  byStatus: Record<string, number>
  byClass: Record<string, number>
  total: number
} {
  const byStatus: Record<string, number> = Object.fromEntries(
    Object.values(CLASS_STATUS).map((status) => [status, 0])
  )
  const byClass: Record<string, number> = Object.fromEntries(
    EVIDENCE_CLASSES.map((value) => [value, 0])
  )
  for (const entry of entries) {
    byStatus[entry.status] = (byStatus[entry.status] ?? 0) + 1
    if (entry.evidenceClass !== null) {
      byClass[entry.evidenceClass] = (byClass[entry.evidenceClass] ?? 0) + 1
    }
  }
  return { byStatus, byClass, total: entries.length }
}

/**
 * Assembles the certification report.
 *
 * Nothing here certifies an id on its own. An id is certified only when its
 * source evidence was reproduced at the certification base and every external
 * gate for it is closed. Because the candidate heads, the packaged artifact,
 * the deployed environment, the soak, the performance and cost budgets and
 * the owner's acceptance are all open, the certification count stays at zero
 * and the report says so.
 */
/** The inputs the certification report is assembled from. */
export interface CertificationReportInput {
  readonly manifest: ManifestDocument
  readonly manifestPath: string
  readonly receipts: ReadonlyMap<string, EvidenceReceipt>
  readonly receiptProblems: readonly string[]
  readonly checkout: CertificationCheckout
  readonly baseHead: string
  readonly branch: string
  readonly clean: boolean
  readonly candidateArtifacts: CandidateArtifacts
  readonly journeys?: readonly Journey[]
  readonly changedTestFiles?: ReadonlySet<string>
  readonly changedReceipts?: ReadonlySet<string>
  readonly reproduced?: ReadonlyMap<string, Reproduction>
  readonly readiness?: ReadonlyMap<string, readonly ReadinessCriterion[]>
  readonly readinessProbes?: readonly ReadinessProbeResult[]
  readonly discovered?: ReadonlyMap<string, readonly DiscoveredQualification[]>
  readonly unrunnableQualifications?: readonly UnrunnableQualification[]
  readonly candidatePackageVersion?: string | null
}

export function buildReport({
  manifest,
  manifestPath,
  receipts,
  receiptProblems,
  checkout,
  baseHead,
  branch,
  clean,
  candidateArtifacts,
  journeys = [],
  changedTestFiles = new Set(),
  changedReceipts = new Set(),
  reproduced = new Map(),
  readiness = new Map(),
  readinessProbes = [],
  discovered = new Map(),
  unrunnableQualifications = [],
  candidatePackageVersion = null,
}: CertificationReportInput): CertificationReport {
  const entries = buildCertificationMap({
    manifest,
    receipts,
    checkout,
    baseHead,
    changedTestFiles,
    reproduced,
    readiness,
    discovered,
  })
  const pinned = manifest.repositories?.[HOME_REPOSITORY]?.sourceSha ?? null
  const distance: RevisionDistance =
    pinned === null
      ? { behind: null, relation: 'unknown' }
      : revisionDistance(checkout, pinned, baseHead)
  const counts = countEntries(entries)
  const byDisposition: Record<string, number> = Object.fromEntries(
    DISPOSITIONS.map((value) => [value, 0])
  )
  for (const entry of entries) {
    if (!DISPOSITIONS.includes(entry.disposition)) throw new Error('unknown row disposition')
    byDisposition[entry.disposition] += 1
  }
  const sourceVerified = entries.filter((entry) => entry.status === CLASS_STATUS.verified)
  const certified = entries.filter(
    (entry) => entry.status === CLASS_STATUS.verified && entry.blockingGates.length === 0
  )
  const gates: CertificationGate[] = GATES.map((gate) => ({ ...gate, status: 'open' }))
  const candidateHeads = candidateArtifacts.candidates.map((candidate: AcceptedCandidate) => ({
    candidateId: candidate.candidateId,
    commit: candidate.commit,
    channel: candidate.channel,
    evidenceClass: candidate.evidenceClass,
    status: 'accepted',
    ids: candidate.ids,
  }))
  const rejectedHeads = candidateArtifacts.rejections.map(
    (rejection: CandidateArtifactRejection) => ({
      candidateId: rejection.candidateId,
      status: rejection.status,
      reason: rejection.reason,
    })
  )
  return {
    schema: CERTIFICATION_SCHEMA,
    issues: CERTIFICATION_ISSUES,
    generatedFrom: manifestPath,
    base: {
      repository: HOME_REPOSITORY,
      commit: baseHead,
      branch,
      clean,
    },
    candidate: {
      repository: HOME_REPOSITORY,
      commit: baseHead,
      packageVersion: candidatePackageVersion,
      frozen: true,
      note: 'The source candidate is frozen at this commit. Every result in this report is bound to it.',
    },
    manifest: {
      path: manifestPath,
      pinnedCommit: pinned,
      contractVersions: manifest.compatibility?.contractVersions ?? [],
      behind: distance.behind,
      sourceComparisonAvailable: pinned === null || checkout.commitExists(pinned),
      relation: distance.relation,
      stale: pinned !== null && pinned !== baseHead,
      changedTests: [...changedTestFiles].toSorted(),
      changedReceipts: [...changedReceipts].toSorted(),
      receiptProblems,
    },
    counts: {
      ...counts,
      certified: certified.length,
      sourceVerified: sourceVerified.length,
      byDisposition,
      pendingGates: gates.length,
    },
    classes: { all: EVIDENCE_CLASSES, machine: MACHINE_CLASSES },
    readinessProbes,
    unrunnableQualifications,
    entries,
    candidates: {
      status: candidateArtifacts.status,
      accepted: candidateHeads,
      rejected: rejectedHeads,
    },
    journeys,
    gates,
    certification: {
      certified: certified.length,
      sourceVerified: sourceVerified.length,
      total: REQUIRED_IDS.length,
      state: certified.length === REQUIRED_IDS.length ? 'complete' : 'incomplete',
      statement:
        certified.length === REQUIRED_IDS.length
          ? `certification: complete (${certified.length} of ${REQUIRED_IDS.length})`
          : `certification: incomplete (${certified.length} of ${REQUIRED_IDS.length} certified; ${sourceVerified.length} source-verified; ${gates.length} external gates open)`,
    },
  }
}

/**
 * The exit code of a certification run.
 *
 * A run succeeds when the report was produced and nothing is invalid. In
 * strict mode it succeeds only when every id is certified, so a strict run
 * exits non-zero for as long as any id is uncertified, whatever the reason.
 */
export function certificationExitCode(
  report: CertificationReport,
  { strict = false }: { strict?: boolean } = {}
): number {
  if (!strict) return 0
  return report.certification.state === 'complete' ? 0 : 1
}

/** Human summary of the report. */
export function summarize(report: CertificationReport): string {
  const lines: string[] = []
  lines.push(`base: ${report.base.repository}@${report.base.commit} (${report.base.branch})`)
  lines.push(
    `manifest: ${report.manifest.path} pinned ${String(report.manifest.pinnedCommit).slice(0, 8)}` +
      (report.manifest.stale
        ? ` (stale, ${report.manifest.behind ?? '?'} commits behind the base)`
        : ' (current)')
  )
  if (report.manifest.sourceComparisonAvailable === false)
    lines.push(
      'Pinned source history unavailable: prior receipts cannot establish unchanged candidate content.'
    )
  lines.push(
    `contract versions: ${report.manifest.contractVersions.length === 0 ? 'none declared' : report.manifest.contractVersions.join(' ')}`
  )
  lines.push(JSON.stringify(report.counts.byStatus))
  lines.push(JSON.stringify(report.counts.byClass))
  lines.push(`dispositions: ${JSON.stringify(report.counts.byDisposition)}`)
  lines.push(
    `candidate: ${report.candidate.repository}@${report.candidate.commit} package ${report.candidate.packageVersion ?? 'unknown'}`
  )
  for (const probe of report.readinessProbes ?? []) {
    lines.push(
      `readiness ${probe.criterion}: ${probe.status} at ${probe.revision.slice(0, 8)} (${probe.probes.map((entry) => `${entry.probe}=${entry.count}`).join(' ')})`
    )
  }
  for (const problem of report.manifest.receiptProblems) lines.push(`receipt: ${problem}`)
  for (const qualification of report.unrunnableQualifications ?? []) {
    lines.push(`qualification not run: ${qualification.file} (${qualification.reason})`)
  }
  for (const rejection of report.candidates.rejected) {
    lines.push(
      `candidate ${rejection.candidateId ?? '(manifest)'}: ${rejection.status}: ${rejection.reason}`
    )
  }
  for (const journey of report.journeys) {
    lines.push(
      `journey ${journey.kind}: ${journey.status}${journey.exitCode === null ? '' : ` (exit ${journey.exitCode})`} ${journey.command ?? ''}`
    )
    for (const build of journey.builds ?? []) {
      lines.push(
        `  build ${build.status} ${build.package}${build.durationMs ? ` ${Math.round(build.durationMs)}ms` : ''}`
      )
    }
    for (const consumer of journey.consumers ?? []) {
      lines.push(
        `  consumer ${consumer.status} ${consumer.package}${consumer.reason ? ` (${consumer.reason})` : ''}`
      )
    }
    for (const result of journey.results ?? []) {
      lines.push(
        `  ${result.status} ${result.file} pass=${result.pass} fail=${result.fail} exit=${result.exitCode} ${Math.round(result.durationMs)}ms`
      )
    }
    if (journey.reason) lines.push(`  reason: ${journey.reason}`)
  }
  for (const entry of report.entries.filter((item) => item.status !== CLASS_STATUS.verified)) {
    lines.push(`${entry.id}: ${entry.status}: ${entry.reasons.join('; ')}`)
  }
  for (const gate of report.gates) lines.push(`gate ${gate.id}: open (${gate.owner})`)
  lines.push(report.certification.statement)
  return lines.join('\n')
}

const defaultRepositoryRoot = resolve(fileURLToPath(new URL('../..', import.meta.url)))
const defaultManifest = 'docs/plans/m18-evidence-manifest.json'
const defaultInventory = 'docs/plans/m18-readiness-inventory.json'
const defaultCandidateArtifacts = 'docs/plans/m18-candidate-artifacts.json'

/** Reads a JSON file, returning null when it does not exist. */
/** The readiness inventory the runner reads: its criteria, and the presence probes they name. */
export interface ReadinessInventory {
  readonly criteria?: readonly ReadinessCriterion[]
  readonly probes?: Readonly<Record<string, ReadinessProbe>>
}

/** Narrows the readiness record at the JSON boundary: it is an object, or it is absent. */
function readReadinessInventory(value: unknown): ReadinessInventory | null {
  return isObject(value) ? (value as ReadinessInventory) : null
}

/** Reads a JSON file, returning null when it does not exist and undefined when it cannot be
 * parsed. The value is untrusted: every reader narrows it before reading a field. */
function readJsonOrNullEffect(path: string): Effect.Effect<unknown, HostOperationFailure> {
  return Effect.gen(function* () {
    if (!(yield* hostSync(() => existsSync(path)))) return null
    return yield* hostSync((): unknown => JSON.parse(readFileSync(path, 'utf8'))).pipe(
      Effect.orElseSucceed(() => undefined)
    )
  })
}

/** The real CLI boundary, also callable with isolated roots and output streams. */
/** The journeys a caller may replace, so a lane can be exercised without spawning anything. */
export interface CertificationCommandOperations {
  readonly clean?: typeof runCleanCheckoutJourney
  readonly disposable?: typeof runDisposableIntegrationJourney
}

/** The command's inputs: the roots it reads and the streams its verdict goes to. */
export interface CertificationCommandOptions {
  readonly repositoryRoot?: string
  readonly writeOut?: (text: string) => void
  readonly writeError?: (text: string) => void
  readonly operations?: CertificationCommandOperations
}

function runCertificationCommandEffect(
  args: readonly string[],
  {
    repositoryRoot = defaultRepositoryRoot,
    writeOut = (text: string) => process.stdout.write(text),
    writeError = (text: string) => process.stderr.write(text),
    operations = {},
  }: CertificationCommandOptions = {}
): Effect.Effect<number> {
  return Effect.gen(function* () {
    const repoRoot = repositoryRoot
    const cleanJourney = operations.clean ?? runCleanCheckoutJourney
    const disposableJourney = operations.disposable ?? runDisposableIntegrationJourney
    const json = args.includes('--json')
    const strict = args.includes('--strict')
    const run = args.includes('--run')
    const positional = []
    let baseOverride = null
    let databaseUrl = null
    let databaseMigrationUrl = null
    let candidateManifestPath = defaultCandidateArtifacts
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index]
      if (arg === '--base') baseOverride = args[(index += 1)] ?? null
      else if (arg === '--database-url') databaseUrl = args[(index += 1)] ?? null
      else if (arg === '--database-migration-url') databaseMigrationUrl = args[(index += 1)] ?? null
      else if (arg === '--candidate-manifest')
        candidateManifestPath = args[(index += 1)] ?? defaultCandidateArtifacts
      else if (arg === '--repo') index += 1
      else if (arg === '--json' || arg === '--strict' || arg === '--run') {
        // A boolean flag; its effect was already read from the argument list.
      } else if (arg.startsWith('--')) return yield* failWith(new Error(`unknown option ${arg}`))
      else positional.push(arg)
    }
    const manifestPath = resolve(repoRoot, positional[0] ?? defaultManifest)
    // A directory here means an option value was mistaken for the manifest
    // path. The runner refuses rather than reading a directory as a file.
    if (
      (yield* hostSync(() => existsSync(manifestPath))) &&
      !(yield* hostSync(() => statSync(manifestPath).isFile()))
    ) {
      return yield* failWith(new Error(`the manifest path ${manifestPath} is not a file`))
    }
    const manifest: ManifestDocument = yield* hostSync(() =>
      JSON.parse(readFileSync(manifestPath, 'utf8'))
    )
    const checkout = repositoryCheckout(repoRoot)
    const requestedBase =
      baseOverride ??
      (yield* hostSync(() => runCommand('git', ['rev-parse', 'HEAD'], { cwd: repoRoot }).trim()))
    if (!SHA.test(requestedBase) || !(yield* hostSync(() => checkout.commitExists(requestedBase))))
      return yield* failWith(
        new Error('certification base must be an existing full 40-character commit SHA')
      )
    const baseHead = yield* hostSync(() =>
      runCommand('git', ['rev-parse', `${requestedBase}^{commit}`], {
        cwd: repoRoot,
      }).trim()
    )
    const branch = yield* hostSync(() =>
      runCommand('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repoRoot,
      }).trim()
    )
    const clean =
      (yield* hostSync(() =>
        runCommand('git', ['status', '--porcelain'], { cwd: repoRoot }).trim()
      )).length === 0
    const { receipts, problems } = yield* readReceiptsEffect(manifest, repoRoot)
    const candidateRaw = yield* readJsonOrNullEffect(resolve(repoRoot, candidateManifestPath))
    const candidateArtifacts = yield* hostSync(() =>
      validateCandidateArtifacts(candidateRaw ?? null, {
        baseHead,
        contractVersions: manifest.compatibility?.contractVersions ?? [],
        checkout,
        root: repoRoot,
      })
    )
    const pinned = manifest.repositories?.[HOME_REPOSITORY]?.sourceSha ?? null
    const citedTestPaths = [
      ...new Set(
        (manifest.entries ?? [])
          .flatMap((entry) => entry.repoEvidence ?? [])
          .filter((item) => item.kind === 'test-reference')
          .map((item) => item.path)
      ),
    ].filter((path) => safePath(path) !== null)
    const citedReceiptPaths = [
      ...new Set(
        (manifest.entries ?? [])
          .flatMap((entry) => entry.repoEvidence ?? [])
          .filter((item) => item.kind === 'execution-reference')
          .map((item) => item.path)
      ),
    ].filter((path) => safePath(path) !== null)
    const changedTests =
      pinned !== null && pinned !== baseHead
        ? yield* changedSinceEffect(checkout, pinned, baseHead, citedTestPaths)
        : []
    const changedReceipts =
      pinned !== null && pinned !== baseHead
        ? yield* changedSinceEffect(checkout, pinned, baseHead, citedReceiptPaths)
        : []
    const changedTestFiles = new Set(changedTests ?? [])
    const changedReceiptFiles = new Set(changedReceipts ?? [])

    // The #1224 readiness record is the reviewed second source: it names, for
    // each of its criteria, the acceptance and requirement ids the criterion
    // comes from, and it defines the presence probes that qualify a criterion
    // against product source at a revision.
    const inventoryPath = resolve(repoRoot, defaultInventory)
    const inventory = readReadinessInventory((yield* readJsonOrNullEffect(inventoryPath)) ?? null)
    const readiness = new Map()
    if (inventory !== null && Array.isArray(inventory.criteria)) {
      for (const id of REQUIRED_IDS) {
        const criteria = readinessCriteriaForId(inventory.criteria, id)
        if (criteria.length > 0) readiness.set(id, criteria)
      }
    }
    const readinessProbes =
      inventory === null
        ? []
        : yield* hostSync(() =>
            executeReadinessProbes({
              criteria: inventory.criteria,
              probes: inventory.probes,
              revision: baseHead,
              cwd: repoRoot,
            })
          )

    const journeys: Journey[] = []
    let reproduced: Map<string, Reproduction> = new Map()
    let discovered: Map<string, DiscoveredQualification[]> = new Map()
    let unrunnableQualifications: UnrunnableQualification[] = []
    if (run) {
      const map = yield* hostSync(() =>
        buildCertificationMap({
          manifest,
          receipts,
          checkout,
          baseHead,
          changedTestFiles,
          reproduced,
          readiness,
        })
      )
      // A row the manifest maps no evidence for still gets an inventory: the
      // available qualifications at the frozen candidate are searched for, and
      // the ones that can be run are run.
      const discoveredFiles = new Set<string>()
      const mentionCache = new Map<string, string[]>()
      discovered = new Map()
      for (const entry of map) {
        if (entry.status !== CLASS_STATUS.pending) continue
        const found = yield* discoverQualificationsEffect({
          gaps: entry.gaps,
          revision: baseHead,
          cwd: repoRoot,
          cache: mentionCache,
        })
        discovered.set(entry.id, found)
        for (const gap of found) {
          for (const lead of gap.leads) {
            if (gap.unmentioned.length > 0 || lead.score !== gap.tokens.length) continue
            if (!classifyRunnable(lead.file).runnable) continue
            discoveredFiles.add(lead.file)
          }
        }
      }
      const lane = nonUiLane(map)
      const laneFiles = new Set(lane.map((file) => file.path))
      // A discovered qualification is run in the lane that can run it, and
      // only when a lane of this repository actually runs the file. A file
      // that no lane runs here is named in the report instead of being run in
      // the wrong lane, where an environment difference would look like a
      // product failure.
      const lanes = yield* repositoryLaneFilesEffect(baseHead, repoRoot)
      const discoveredUnitFiles = new Set<string>()
      const discoveredIntegrationFiles = new Set<string>()
      const discoveredOutsideLanes = new Set<string>()
      for (const file of discoveredFiles) {
        if (laneFiles.has(file)) continue
        if (BROWSER_CONDITION_FILES.has(file)) continue
        if (!classifyRunnable(file).runnable) continue
        const repositoryLane = repositoryLaneFor(file, lanes)
        if (repositoryLane === 'unit') {
          discoveredUnitFiles.add(file)
          continue
        }
        if (repositoryLane === 'integration') {
          discoveredIntegrationFiles.add(file)
          continue
        }
        discoveredOutsideLanes.add(file)
      }
      // A file that demands the Docker capture provisioning needs a second,
      // separately provisioned disposable instance. It refuses to skip
      // silently, so it is named with that prerequisite rather than run
      // without it.
      const captureProvisioning = yield* captureProvisioningFilesEffect(baseHead, repoRoot, [
        ...discoveredIntegrationFiles,
      ])
      for (const file of captureProvisioning) discoveredIntegrationFiles.delete(file)
      unrunnableQualifications = [
        ...[...discoveredOutsideLanes].map((file) => ({
          file,
          reason:
            'no lane of this repository runs the file, so it is named here rather than run in the wrong lane',
        })),
        ...captureProvisioning.map((file) => ({
          file,
          reason:
            'the file requires the Docker capture provisioning (MIGRATION_SNAPSHOT_CAPTURE_DATABASE_URL), a second separately provisioned disposable instance',
        })),
      ]
      const journey = yield* hostSync(() =>
        cleanJourney({
          checkout,
          baseHead,
          files: lane.map((file) => file.path),
          sourceRoot: repoRoot,
        })
      )
      journeys.push(journey)
      reproduced = new Map<string, Reproduction>(
        journey.results.map((result) => [
          result.file,
          { status: result.status, passing: result.passing },
        ])
      )
      // The discovered qualifications run in their own lane, so a lane
      // mismatch in a discovered file cannot make the cited lane fail.
      const discoveredLaneFiles = [...discoveredUnitFiles].toSorted()
      if (discoveredLaneFiles.length > 0) {
        const discoveredJourney = yield* hostSync(() =>
          cleanJourney({
            checkout,
            baseHead,
            files: discoveredLaneFiles,
            sourceRoot: repoRoot,
            kind: 'discovered',
          })
        )
        journeys.push(discoveredJourney)
        for (const result of discoveredJourney.results ?? []) {
          reproduced.set(result.file, { status: result.status, passing: result.passing })
        }
      }
      const browser = browserConditionLane(map)
      if (browser.length > 0) {
        const browserJourney = yield* hostSync(() =>
          cleanJourney({
            checkout,
            baseHead,
            files: browser,
            sourceRoot: repoRoot,
            kind: 'browser-condition',
            conditions: 'browser',
          })
        )
        journeys.push(browserJourney)
        for (const result of browserJourney.results ?? []) {
          reproduced.set(result.file, { status: result.status, passing: result.passing })
        }
      }
      const disposable = yield* hostSync(() =>
        disposableJourney({
          checkout,
          baseHead,
          // The cited database-backed files, and the discovered ones that the
          // same disposable database can qualify.
          files: [...new Set([...disposableLane(map), ...discoveredIntegrationFiles])].toSorted(),
          databaseUrl: databaseUrl ?? '',
          databaseMigrationUrl: databaseMigrationUrl ?? null,
        })
      )
      journeys.push(disposable)
      for (const result of disposable.results ?? []) {
        reproduced.set(result.file, { status: result.status, passing: result.passing })
      }
    }
    const candidatePackageVersion: string | null = yield* hostSync(() => {
      const blob = checkout.blobAtSha(baseHead, 'package.json')
      if (blob === null || !blob.regular) return null
      try {
        const parsed: unknown = JSON.parse(blob.bytes().toString('utf8'))
        if (!isObject(parsed)) return null
        return typeof parsed.version === 'string' ? parsed.version : null
      } catch {
        return null
      }
    })
    const report = yield* hostSync(() =>
      buildReport({
        manifest,
        manifestPath: relative(repoRoot, manifestPath),
        receipts,
        receiptProblems: problems,
        checkout,
        baseHead,
        branch,
        clean,
        candidateArtifacts,
        journeys,
        changedTestFiles,
        changedReceipts: changedReceiptFiles,
        reproduced,
        readiness,
        readinessProbes,
        discovered,
        unrunnableQualifications,
        candidatePackageVersion,
      })
    )
    yield* Effect.sync(() => {
      writeOut(json ? `${JSON.stringify(report, null, 2)}\n` : `${summarize(report)}\n`)
      if (strict && !json && report.certification.state !== 'complete') {
        writeOut('strict: not every id is certified\n')
      }
    })
    return certificationExitCode(report, { strict })
  }).pipe(
    Effect.catch((failure) =>
      Effect.sync(() => {
        const error = failure instanceof HostOperationFailure ? failure.original : failure
        // An internal failure is a failure. The stack is printed so the cause is
        // diagnosable, and the exit code is non-zero.
        writeError(`${error instanceof Error ? error.stack : String(error)}\n`)
        return 1
      })
    )
  )
}

export function runCertificationCommand(
  args: readonly string[],
  options: CertificationCommandOptions = {}
): number {
  return runHostSync(runCertificationCommandEffect(args, options))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  process.exitCode = runHostSync(runCertificationCommandEffect(process.argv.slice(2)))

export { ACCEPTANCE_IDS, REQUIREMENT_IDS, REQUIRED_IDS }
