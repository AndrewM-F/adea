import { spawnSync } from 'node:child_process'
import { access, readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { assertFocusedJourneyPassed, buildAcceptanceReceipt } from './acceptance-receipt.ts'
import type { AcceptanceReceipt } from './acceptance-receipt.ts'
import { classifyEvidence } from './evidence.ts'
import type { EvidenceClass } from './evidence.ts'
import { readCheckoutProvenance } from './provenance.ts'
import type { CheckoutProvenance } from './provenance.ts'
import { assertDatabaseProof } from './recovery.ts'
import { fixtureEnvironment, memoryEnvironment, resolveLocalDockerEndpoint } from './policy.ts'
// The Database Proof's service module narrows the shape at the point of use: the lanes build
// their administrative URL from the validated port and password, never from the environment.
import { dbProofService } from '../db-proof-service.ts'

/** The disposable instance a fixture handle owns, and its cleanup. */
type FixtureHandle = {
  readonly databaseUrl: string
  readonly stop: () => Promise<void>
}

/** The per-job PostgreSQL service the Database Proof reports, in CI only. */
type DbProofService = {
  readonly plaintextAdminUrl: string
}

/** The receipt the dedicated memory lane publishes. */
type MemoryAcceptanceReceipt = {
  readonly status: 'passed'
  readonly mode: 'memory'
  readonly journeys: number
  readonly postgres: 'not-run'
  readonly evidence: EvidenceClass
  readonly proofKind: 'memory-journey'
  readonly checkout: CheckoutProvenance
  readonly module: CheckoutProvenance
  readonly source: CheckoutProvenance
}

/** The fresh-schema receipt, at the fields this lane reads. */
type FreshSchemaReceipt = {
  readonly status: 'passed'
  readonly migrations: number
  readonly desktopPrincipal?: unknown
}

/** The prefix the fixture prints its receipt with. */
const FRESH_SCHEMA_RECEIPT_PREFIX = 'FRESH_SCHEMA_ACCEPTANCE '

/** The phases the fixture may report, and the only tokens that survive. */
const FRESH_SCHEMA_FAILURE_PHASE =
  /^FRESH_SCHEMA_FAILURE_PHASE (create-canonical-db|database-health|verify-migrations|migration-invariants|provider-schema|fresh-auth-journey|desktop-principal-journey|cleanup)$/

/** True when the value is a JSON object, which is what a receipt line holds. */
function isJsonObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** True when the value is a whole migration count. */
function isMigrationCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value)
}

/**
 * Reads the receipt the fresh-schema fixture prints.
 *
 * The stdout line is parsed as JSON and then narrowed field by field, so a
 * receipt that is not JSON and a receipt of the wrong shape are both refused
 * here rather than believed by the caller.
 */
function readFreshSchemaReceipt(output: string): FreshSchemaReceipt {
  const line = output
    .trim()
    .split('\n')
    .filter((value) => value.startsWith(FRESH_SCHEMA_RECEIPT_PREFIX))
    .at(-1)
  if (!line) throw new Error('fresh-schema receipt missing')
  let parsed: unknown
  try {
    parsed = JSON.parse(line.slice(FRESH_SCHEMA_RECEIPT_PREFIX.length))
  } catch {
    // A receipt that is not JSON is an invalid receipt, not a parse error the
    // caller has to interpret.
    throw new Error('invalid fresh-schema receipt')
  }
  if (!isJsonObject(parsed) || parsed.status !== 'passed' || !isMigrationCount(parsed.migrations)) {
    throw new Error('invalid fresh-schema receipt')
  }
  return {
    status: 'passed',
    migrations: parsed.migrations,
    desktopPrincipal: parsed.desktopPrincipal,
  }
}

// The checkout this code came from.
const moduleRoot = fileURLToPath(new URL('../../../', import.meta.url))
const repositoryFlag = process.argv.indexOf('--repository')
const root = repositoryFlag === -1 ? moduleRoot : resolve(process.argv[repositoryFlag + 1] ?? '.')
const repositoryFile = (path: string): URL => pathToFileURL(resolve(root, path))
// The provenance of every root this run exercises: the tree the code came
// from and the tree the run tested. A receipt names both, so a result can
// never be labelled with the commit of a checkout that did not produce it.
const module = readCheckoutProvenance(moduleRoot)
const checkout = readCheckoutProvenance(root)
// Dedicated memory mode never imports provisioning or connects to PostgreSQL.
if (process.argv.includes('--memory')) {
  const sourceRoot = resolve(process.env.FRESH_AUTH_SOURCE_ROOT ?? root)
  // The reviewed source tree is a root of its own when it is not the tree the
  // run tested, and its provenance is named with the rest.
  const source = readCheckoutProvenance(sourceRoot)
  for (const path of ['packages/auth/src/better-auth-server.ts', 'packages/auth/src/delivery.ts']) {
    try {
      await access(resolve(sourceRoot, path))
    } catch {
      throw new Error(
        'memory acceptance prerequisite missing: ' + path + '; use reviewed #1466 source'
      )
    }
  }
  if (process.argv.includes('--preflight')) {
    console.log('Memory acceptance source prerequisites present; no tests or database started.')
    process.exit(0)
  }
  const result = spawnSync(
    'bun',
    [
      '--no-env-file',
      '--conditions=react-server',
      'test',
      'scripts/database/fresh-postgres-acceptance/web-lifecycle-memory.test.ts',
      'scripts/database/fresh-postgres-acceptance/desktop-origin-revocation.test.ts',
    ],
    {
      cwd: root,
      env: memoryEnvironment(sourceRoot),
      encoding: 'utf8',
      timeout: 30_000,
      killSignal: 'SIGKILL',
    }
  )
  const output = (result.stdout ?? '') + (result.stderr ?? '')
  if (
    result.error ||
    result.status !== 0 ||
    !/\b2 pass\b/.test(output) ||
    /\b[1-9]\d* skip\b/.test(output)
  ) {
    throw new Error(
      'memory acceptance failed or did not execute both journeys; raw output withheld'
    )
  }
  const receipt: MemoryAcceptanceReceipt = {
    status: 'passed',
    mode: 'memory',
    journeys: 2,
    postgres: 'not-run',
    // The memory lane runs synthetic journeys against an in-memory database.
    // It proves the provider's request path and nothing about PostgreSQL, so
    // its receipt carries the weakest class and cannot be counted as more.
    evidence: classifyEvidence('memory-journey'),
    // The kind of proof this receipt is. It is not a database proof, and the
    // recovery procedure refuses it.
    proofKind: 'memory-journey',
    checkout,
    module,
    source,
  }
  console.log(JSON.stringify(receipt))
  process.exit(0)
}
// Fail before starting PostgreSQL when the reviewed auth dependency is absent.
for (const path of [
  'packages/auth/src/better-auth-server.ts',
  'packages/auth/src/delivery.ts',
  'scripts/database/fresh-postgres-acceptance/auth-lifecycle.ts',
  'scripts/database/fresh-postgres-acceptance/fixture.ts',
]) {
  try {
    await access(repositoryFile(path))
  } catch {
    throw new Error(
      'fresh-schema prerequisite missing: ' + path + '; integrate reviewed #1466 first'
    )
  }
}
const authModule: unknown = JSON.parse(
  await readFile(repositoryFile('packages/auth/package.json'), 'utf8')
)
const authDependencies =
  isJsonObject(authModule) && isJsonObject(authModule.dependencies) ? authModule.dependencies : {}
if (!authDependencies['better-auth'] || !authDependencies.pg) {
  throw new Error(
    'fresh-schema acceptance requires reviewed #1466 Better Auth/PostgreSQL dependencies'
  )
}
if (process.argv.includes('--preflight')) {
  console.log('Fresh-schema source prerequisites present; no database started.')
  process.exit(0)
}
// In GitLab CI the job's own PostgreSQL service stands in for the container this lane starts
// locally (scripts/database/db-proof-service.ts). It is the same exact loopback superuser target the
// fixture policy accepts, created for this job alone and removed with it.
const service: DbProofService | null = dbProofService(process.env)
let startCaptureProvisioning!: (register: (handle: FixtureHandle) => void) => FixtureHandle
if (!service) {
  const dockerEndpoint = resolveLocalDockerEndpoint(process.env, () => {
    const result = spawnSync(
      'docker',
      ['context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}'],
      {
        encoding: 'utf8',
        timeout: 5_000,
        killSignal: 'SIGKILL',
      }
    )
    if (result.error || result.status !== 0) throw new Error('Docker context metadata unavailable')
    return result.stdout.trim()
  })
  // Pin this runner process for its entire lifetime, including cleanup/exit handlers.
  // No persistent Docker context or caller environment is changed.
  process.env.DOCKER_HOST = dockerEndpoint
  delete process.env.DOCKER_CONTEXT
  delete process.env.DOCKER_TLS_VERIFY
  delete process.env.DOCKER_CERT_PATH
  ;({ startCaptureProvisioning } = await import(
    repositoryFile('scripts/smoke/capture-provisioning.ts').href
  ))
}
let fixture: FixtureHandle | undefined
let failed = false
let passedReceipt: AcceptanceReceipt | undefined
try {
  fixture = service
    ? { databaseUrl: service.plaintextAdminUrl, stop: async () => {} }
    : startCaptureProvisioning((handle) => {
        fixture = handle
      })
  if (!fixture?.databaseUrl)
    throw new Error('disposable loopback PostgreSQL unavailable; acceptance did not run')
  const result = spawnSync(
    'bun',
    [
      '--no-env-file',
      '--conditions=react-server',
      'run',
      'scripts/database/fresh-postgres-acceptance/fixture.ts',
    ],
    {
      cwd: root,
      env: fixtureEnvironment(fixture.databaseUrl),
      encoding: 'utf8',
      timeout: 180_000,
      killSignal: 'SIGKILL',
    }
  )
  if (result.error || result.status !== 0) {
    // Child failures may include SQL/URL parameters. Do not relay raw output or tokens.
    const phase = (result.stderr ?? '')
      .split(/\r?\n/)
      .map((line) => FRESH_SCHEMA_FAILURE_PHASE.exec(line)?.[1])
      .filter((candidate): candidate is string => candidate !== undefined)
      .at(-1)
    // Only fixed allow-listed tokens survive; stderr remains otherwise withheld.
    if (phase) console.error('fresh-schema fixture phase: ' + phase)
    throw new Error('fresh-schema fixture failed; exit=' + result.status)
  }
  const receipt = readFreshSchemaReceipt(result.stdout)
  // The focused desktop principal journey runs in this lane, against the same
  // validated instance and the same isolated environment. It never starts a
  // container itself, so it can only execute here.
  const focused = spawnSync(
    'bun',
    [
      '--no-env-file',
      '--conditions=react-server',
      'test',
      'scripts/database/fresh-postgres-acceptance/desktop-principal-lifecycle.test.ts',
    ],
    {
      cwd: root,
      env: fixtureEnvironment(fixture.databaseUrl),
      encoding: 'utf8',
      timeout: 600_000,
      killSignal: 'SIGKILL',
    }
  )
  const focusedOutput = (focused.stdout ?? '') + (focused.stderr ?? '')
  if (focused.error || focused.status !== 0) {
    throw new Error('the desktop principal acceptance phase failed; exit=' + focused.status)
  }
  // The journey must have executed: nothing skipped, and the receipt it prints
  // must say it passed. A pass count alone cannot prove that, because the
  // offline regressions of the focused file always run.
  assertFocusedJourneyPassed(focusedOutput)
  passedReceipt = buildAcceptanceReceipt({
    migrations: receipt.migrations,
    // The receipt names the class of its own evidence: a disposable loopback
    // instance of the real provider and the real database. It is not a CI
    // result and not a live one, and it may not be recorded as either.
    evidence: classifyEvidence('local-disposable'),
    checkout,
    module,
    desktopPrincipal: receipt.desktopPrincipal,
  })
  // The lane publishes a receipt the recovery procedure can consume. A
  // receipt it cannot consume is not a receipt, and the run fails rather than
  // publishing one.
  assertDatabaseProof(passedReceipt)
} catch (error) {
  failed = true
  console.error(error instanceof Error ? error.message : error)
} finally {
  try {
    await fixture?.stop()
  } catch {
    failed = true
    console.error('owned PostgreSQL cleanup failed')
  }
}
if (!failed) console.log(JSON.stringify(passedReceipt))
process.exitCode = failed ? 1 : 0
