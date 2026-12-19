import { resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { statfsSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { setTimeout as sleep } from 'node:timers/promises'
import { Effect } from 'effect'
import { runIntegrationTest } from './integration-test-child.ts'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostMain,
  runHostSync,
} from '../tooling/host-effect.ts'
import { assertLocalTestTargets } from '../orchestration/test-target-guard.ts'
import { ciCpus } from './ci-cpus.ts'
import {
  captureCommand,
  composePostgresImage,
  runWithPullFallback,
  withComposeImage,
} from './docker-pull-backoff.ts'
import {
  discoverIntegrationInventory,
  parseIntegrationShard,
  planIntegrationRun,
} from './integration-inventory.ts'
import {
  captureProvisioningDatabaseUrlVariable,
  type CaptureProvisioningHandle,
  startCaptureProvisioning,
} from '../smoke/capture-provisioning.ts'
import {
  CLEANUP_DECISION,
  CLEANUP_REFUSAL,
  DISK_PRESSURE,
  REUSABLE_PORT,
  RESOURCE_MODE,
  buildInventory,
  callerIdentity,
  claimResource,
  claimSharedResource,
  cleanupReceipt,
  currentOwner,
  deriveDisposablePort,
  diskPressureAdmission,
  leaseDirectory,
  listLeases,
  planCleanup,
  processIsAlive,
  reconcileLeases,
  releaseLease,
  releaseSharedResource,
  resolveResourceMode,
  resourceIdentity,
  runTokenFor,
  summariseReceipt,
} from './integration-resource-lease.ts'
import {
  cleanupOwnedResources,
  runBounded,
} from '../database/disposable-postgres-volume-cleanup.ts'
import { proveSelfHostedAuthLifecycle } from '../checks/auth/self-hosted-auth-lifecycle.ts'

const root = resolve(import.meta.dirname, '../..')

/** Suites that need a TLS instance and are run, with skips refused, by the disposable PostgreSQL proof. */
const TLS_PROOF_OWNED_SUITES = ['packages/auth/tests/integration/schema-backup-restore.test.ts']

/**
 * A URL without `sslmode=disable`. The suites that take the lane's admin URL accept a TLS mode or
 * none, and with none the client falls back to what the instance offers.
 */
function withoutDisabledTls(value: string): string {
  return value
    .replace(/([?&])sslmode=disable(&|$)/u, (_match: string, lead: string, tail: string) =>
      tail ? lead : ''
    )
    .replace(/[?&]$/u, '')
}

/** A cleanup plan a failure has already been folded into, before it is applied. */
type RetainedCleanupPlan = ReturnType<typeof planCleanup>

/** How the most recent child ended: the receipt records it separately from the resources' fate. */
interface LastChildOutcome {
  status: number | null
  signal: NodeJS.Signals | null
}

/** The identity that names this run's resources, as `resourceIdentity` or `callerIdentity` reports it. */
interface RunIdentity {
  mode: string
  label: string
  /** Null for a caller-owned target: the lane never removes what it did not create. */
  project: string | null
  container: string | null
  volume: string | null
  network: string | null
  port: string
  database: string
}

/** One Docker object the lane can see, and whether it is there. */
interface DockerResource {
  kind: string
  name: string
  label: string | null
  present: boolean
  attached?: boolean
}

/** Docker's answer when a network is not there. */
const ABSENT_NETWORK = /no such network|not found/iu

// The bytes the lane's storage would have to grow into.
//
// The lane creates a volume, so it asks the disk first. A run that cannot read
// the disk is refused: an unknown disk is not a free disk.
//
// Docker Desktop keeps its data inside a virtual machine, so the root it
// reports is not a path on this host. The home directory is on the same
// volume as that image, and the temporary directory is the last place the
// lane looks. If none of them can be read, the run is refused.
function availableDiskBytesEffect() {
  return Effect.gen(function* () {
    const candidates: string[] = []
    const result = yield* hostSync(() =>
      spawnSync('docker', ['info', '--format', '{{.DockerRootDir}}'], {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      })
    )
    if (result.status === 0) {
      const directory = result.stdout.trim()
      if (directory !== '') candidates.push(directory)
    }
    candidates.push(homedir())
    candidates.push(tmpdir())
    for (const candidate of candidates) {
      const bytes = yield* hostSync(() => {
        const stats = statfsSync(candidate)
        return stats.bavail * stats.bsize
      }).pipe(Effect.orElseSucceed(() => null))
      if (bytes !== null) return bytes
    }
    return null
  })
}

function listDockerLinesEffect(args: string[]) {
  return hostSync(() => {
    const result = spawnSync('docker', args, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    })
    if (result.status !== 0) return []
    return result.stdout.split(/\r?\n/).filter(Boolean)
  })
}

// The liveness of an owner is read from the process table, not assumed. An
// owner on another host cannot be probed, and an unprobeable owner is treated
// as a live one, so a resource somebody else may still hold is never taken.
const ownerIsAlive = (pid: number, ownerHostname: string | undefined): boolean =>
  processIsAlive(pid, ownerHostname)

// Reads the resources the lane can see, without changing any of them.
//
// The image is read because it is reused, never removed. The project's own
// resources are read because they are the ones this run may remove. The
// volumes that carry no project label are read because they are the ones the
// lane must never touch: a volume that is merely unattached is not evidence of
// ownership, and it is never safe to delete.
function inspectDockerResourcesEffect(targetIdentity: RunIdentity) {
  return Effect.gen(function* () {
    const resources: DockerResource[] = []
    const image = yield* hostSync(() => composePostgresImage(root))
    const inspected = yield* hostSync(() =>
      runBounded('docker', ['image', 'inspect', image], {
        spawnSync,
        timeoutMs: 30_000,
      })
    )
    resources.push({ kind: 'image', name: image, label: null, present: inspected.status === 0 })
    if (!targetIdentity.project) return resources

    const listedByKind: [string, string[]][] = [
      [
        'container',
        [
          'ps',
          '-a',
          '--filter',
          `label=com.docker.compose.project=${targetIdentity.project}`,
          '--format',
          '{{.Names}}',
        ],
      ],
      [
        'volume',
        [
          'volume',
          'ls',
          '--filter',
          `label=com.docker.compose.project=${targetIdentity.project}`,
          '--format',
          '{{.Name}}',
        ],
      ],
      [
        'network',
        [
          'network',
          'ls',
          '--filter',
          `label=com.docker.compose.project=${targetIdentity.project}`,
          '--format',
          '{{.Name}}',
        ],
      ],
    ]
    for (const [kind, args] of listedByKind) {
      for (const name of yield* listDockerLinesEffect(args)) {
        resources.push({ kind, name, label: targetIdentity.project, present: true })
      }
    }
    for (const name of yield* listDockerLinesEffect([
      'volume',
      'ls',
      '--filter',
      'label!=com.docker.compose.project',
      '--format',
      '{{.Name}}',
    ])) {
      resources.push({ kind: 'volume', name, label: null, present: true, attached: false })
    }
    return resources
  })
}

let usesExplicitDatabase = false
let ownership: 'caller' | 'owned' = 'owned'
let identity: RunIdentity
let leaseDirectoryPath = ''
let runId = ''
let sharedClaim: ReturnType<typeof claimSharedResource> | null = null
let lease: NonNullable<ReturnType<typeof claimResource>['lease']>
const startupAbort = new AbortController()
let startingLocalPostgres = false
let interruptedSignal: NodeJS.Signals | undefined
let signalListeners: [NodeJS.Signals, () => void][] = []
const mainSignalListeners: ['SIGINT' | 'SIGTERM', () => void][] = []
let startedLocalPostgres = false
let captureProvisioning: CaptureProvisioningHandle | null = null
let primaryFailure: unknown
let lastChildOutcome: LastChildOutcome | null = null
let cleanupSettled = false
let activeTestAbort: AbortController | null = null
let childExitUnconfirmed = false

function run(command: string, args: string[], environment: NodeJS.ProcessEnv, cwd = root) {
  return hostSync(() => {
    const result = spawnSync(command, args, {
      cwd,
      encoding: 'utf8',
      env: environment,
      stdio: 'inherit',
    })
    lastChildOutcome = { status: result.status ?? null, signal: result.signal ?? null }
    if (result.error) throw result.error
    if (result.status !== 0) {
      const outcome = result.signal ? `signal ${result.signal}` : `exit code ${result.status}`
      throw new Error(`${command} ${args.join(' ')} failed with ${outcome}`)
    }
  })
}

/**
 * ADEA_JUNIT_DIR (set by the CI job) writes one JUnit file per `bun test` run of this shard, so a
 * fleet qualification run can count the tests that really ran instead of trusting the exit status.
 */
function junitArgs(suite: string): string[] {
  const directory = process.env.ADEA_JUNIT_DIR
  if (!directory) return []
  const slice = (process.env.ADEA_INTEGRATION_SHARD ?? '1/1').replace('/', '-of-')
  return [
    '--reporter=junit',
    `--reporter-outfile=${resolve(root, directory, `integration-${suite}-${slice}.xml`)}`,
  ]
}

function runTest(command: string, args: string[], environment: NodeJS.ProcessEnv, cwd = root) {
  return hostNative(async () => {
    const controller = new AbortController()
    activeTestAbort = controller
    try {
      if (interruptedSignal) controller.abort()
      const outcome = await runIntegrationTest(command, args, {
        cwd,
        env: environment,
        signal: controller.signal,
      })
      lastChildOutcome = outcome
      if (interruptedSignal) throw new Error(`integration test interrupted by ${interruptedSignal}`)
      if (outcome.status !== 0) {
        const detail = outcome.signal ? `signal ${outcome.signal}` : `exit code ${outcome.status}`
        throw new Error(`${command} ${args.join(' ')} failed with ${detail}`)
      }
    } catch (error) {
      if ((error as { childExitUnconfirmed?: boolean }).childExitUnconfirmed)
        childExitUnconfirmed = true
      throw error
    } finally {
      activeTestAbort = null
    }
  })
}

// Every Compose call names the project this run owns. A run never drives a
// project it did not label, and never inherits a project name from the
// directory it happens to run in.
function composeArgs(...args: string[]): string[] {
  return identity.project ? ['compose', '--project-name', identity.project, ...args] : args
}

// A bare `compose up` would fail the lane on the shared registry's anonymous pull limit, so the
// start goes through the same fallback and backoff as the E2E setup. Output is echoed once each
// attempt settles so a rate-limited attempt stays visible in the log.
async function composeUpPostgres() {
  const args = composeArgs('up', '-d', '--wait', '--wait-timeout', '30', 'postgres')
  const result = await runWithPullFallback(
    async (image) => {
      const attempt = await captureCommand('docker', args, {
        cwd: root,
        env: withComposeImage({ ...process.env, ADEA_POSTGRES_PORT: identity.port }, image),
        signal: startupAbort.signal,
        processGroup: true,
      })
      if (attempt.stdout) process.stdout.write(attempt.stdout)
      if (attempt.stderr) process.stderr.write(attempt.stderr)
      return attempt
    },
    composePostgresImage(root),
    {
      signal: startupAbort.signal,
      sleep: (milliseconds) => sleep(milliseconds, undefined, { signal: startupAbort.signal }),
    }
  )
  if (result.error) throw result.error
  if (result.status !== 0) {
    throw new Error(`docker ${args.join(' ')} failed with exit code ${result.status}`)
  }
}

function runningComposeServicesEffect() {
  return hostSync(() => {
    const result = spawnSync('docker', composeArgs('ps', '--status', 'running', '--services'), {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    if (result.error) throw new Error('Docker is required when DATABASE_URL is not set')
    if (result.status !== 0) {
      throw new Error('Docker Compose is required when DATABASE_URL is not set')
    }
    return result.stdout.split(/\r?\n/).filter(Boolean)
  })
}

const mainEffect = Effect.gen(function* () {
  // An inherited DATABASE_URL must be a local or CI-created target before anything runs.
  yield* hostSync(() => assertLocalTestTargets())
  usesExplicitDatabase = Boolean(process.env.DATABASE_URL)

  // The lane's database instance is a leased resource, and the mode says how this
  // run may use it. A disposable instance is labelled for this run alone and
  // removed when the run ends. A reusable instance is shared with sequential runs
  // under an exclusive claim, so two live runs never share a database. The lease
  // is written before anything is created, so an interrupted run leaves evidence
  // of what it owned instead of an unexplained resource.
  const requestedMode = resolveResourceMode(process.env)
  // The run's identity. A caller may name the run, and a named run keeps its
  // project, its port and its database identity across a restart, so a restart
  // recovers the recorded lease instead of minting a second, conflicting one.
  const requestedRunId = process.env.ADEA_INTEGRATION_RUN_ID
  const runToken = runTokenFor(requestedRunId)
  runId = requestedRunId ?? `run-${runToken}`
  leaseDirectoryPath = leaseDirectory(process.env)
  const owner = currentOwner()

  // The retention bound on the lane's own records. The records are evidence, and
  // a bound is what keeps the evidence from growing without end.
  const leaseRetentionMs = Number(process.env.ADEA_INTEGRATION_LEASE_RETENTION_MS ?? 604_800_000)

  // The disk the lane's storage would live on. A run that cannot read it is
  // refused, because an unknown disk is not a free disk.
  const diskFloorBytes = Number(process.env.ADEA_INTEGRATION_DISK_FLOOR_BYTES ?? 536_870_912)
  const diskRequiredBytes = Number(process.env.ADEA_INTEGRATION_DISK_REQUIRED_BYTES ?? 536_870_912)

  // An explicit port is the operator's choice and is used as given. A derived one
  // belongs to this run alone, so two concurrent runs never share a port.
  const localPostgresPort =
    process.env.ADEA_POSTGRES_PORT ??
    (requestedMode === RESOURCE_MODE.reusable ? REUSABLE_PORT : deriveDisposablePort(runToken))
  // Match Compose's configured host endpoint without allowing URL/host injection.
  // Explicit targets do not consume the local Compose port.
  if (
    !usesExplicitDatabase &&
    (!/^[1-9]\d{0,4}$/.test(localPostgresPort) || Number(localPostgresPort) > 65535)
  ) {
    return yield* Effect.fail(
      new Error('ADEA_POSTGRES_PORT must be a decimal TCP port between 1 and 65535')
    )
  }

  // The self-hosted auth lifecycle is proven against the instance this lane
  // owns. The suite skips itself when this variable is absent, and a skipped
  // suite is not a proof, so the runner supplies the variable to the run that
  // proves the lifecycle.
  //
  // The variable is deliberately NOT part of the sweep's environment. The
  // administrative URL below is a plain loopback connection, and the
  // backup-and-restore suite that shares this variable requires a
  // certificate-verified TLS connection with the instance's own pinned
  // certificate, which a Compose instance does not have. The lifecycle suite
  // needs no TLS; the sweep must not be handed a URL that another suite would
  // refuse.

  // ADEA_INTEGRATION_SHARD=<index>/<total> runs one explicit slice of the package suites, so a lane
  // can split them across independent databases. Unset runs everything, route flow included. The
  // route flow belongs to shard 1 only. See integration-inventory.ts for the inventory and the split.
  const shard = yield* hostSync(() => parseIntegrationShard(process.env.ADEA_INTEGRATION_SHARD))
  const inventory = yield* hostSync(() => discoverIntegrationInventory(root))
  const plan = yield* hostSync(() => planIntegrationRun(inventory, shard))

  // --plan prints this invocation's selection and exits before any build, Docker, or database work.
  if (process.argv.includes('--plan')) {
    console.log(JSON.stringify({ shard, ...plan }, null, 2))
    yield* hostSync(() => process.exit(0))
    return
  }

  // The identity names the resources this run may use. A caller-supplied target
  // is named by its endpoint and stays the caller's: the lane never removes a
  // target it did not create.
  ownership = usesExplicitDatabase ? 'caller' : 'owned'
  identity = usesExplicitDatabase
    ? callerIdentity(process.env.DATABASE_URL as string)
    : resourceIdentity({ mode: requestedMode, runToken, port: localPostgresPort })

  // --inventory reports what the lane can see and what it would do with each
  // resource. It reads only: it creates nothing, claims nothing and removes
  // nothing.
  if (process.argv.includes('--inventory')) {
    const resources = yield* inspectDockerResourcesEffect(identity)
    const leases = yield* hostSync(() => listLeases(leaseDirectoryPath))
    console.log(
      JSON.stringify(
        buildInventory({
          resources,
          identity,
          leases,
        }),
        null,
        2
      )
    )
    yield* hostSync(() => process.exit(0))
    return
  }

  // The lane is admitted before it claims anything and before it creates
  // anything. A disk that is too full, or a disk that cannot be read, refuses
  // the run rather than filling the machine.
  if (ownership === 'owned') {
    const availableBytes = yield* availableDiskBytesEffect()
    const admission = diskPressureAdmission({
      // An unreadable disk is passed as unknown: both answers refuse the run.
      availableBytes: availableBytes ?? undefined,
      requiredBytes: diskRequiredBytes,
      limitBytes: diskFloorBytes,
    })
    if (admission.decision === DISK_PRESSURE.refused) {
      return yield* Effect.fail(
        new Error(`the integration lane was not admitted: ${admission.reason}`)
      )
    }
  }

  // The claim is taken before the instance is started, so the ownership record
  // exists before the resource does.
  //
  // The lease directory is reconciled first. The records that this run owns are
  // taken back, the settled records that are older than the retention bound are
  // pruned, and every other record is left alone: a record left by a dead run
  // is evidence of a resource that still exists, and removing that resource is
  // an operator's decision, not the lane's.
  const reconciliation = yield* hostSync(() =>
    reconcileLeases({
      directory: leaseDirectoryPath,
      runId,
      identity,
      retentionMs: leaseRetentionMs,
    })
  )
  // The reconciliation is reported, so a reader can see what the lane found
  // before it claimed anything.
  console.log(
    `the integration lease reconciliation found ${reconciliation.found.length} record(s) and pruned ${reconciliation.pruned.length}`
  )

  // The shared claim is one file per resource, created with an exclusive
  // create. Two live runs cannot both hold it, so they cannot share a database
  // even when they read the same empty directory at the same moment.
  sharedClaim = null
  if (ownership === 'owned') {
    sharedClaim = yield* hostSync(() =>
      claimSharedResource({
        directory: leaseDirectoryPath,
        resourceKey: identity.label,
        runId,
        identity,
        owner,
        isProcessAlive: ownerIsAlive,
      })
    )
    if (
      sharedClaim.decision === 'refused' &&
      ownership === 'owned' &&
      requestedMode === RESOURCE_MODE.reusable &&
      (sharedClaim.reason === CLEANUP_REFUSAL.active ||
        sharedClaim.reason === CLEANUP_REFUSAL.unsafeArbitration ||
        sharedClaim.reason === CLEANUP_REFUSAL.uncertain)
    ) {
      // The shared instance is held by a live run, or its lock is residual and
      // its ownership cannot be established. The locked instance is left exactly
      // as it is; this run does not share a database with it, and does not take
      // it either. It takes an instance labelled for itself, and says so.
      identity = resourceIdentity({
        mode: RESOURCE_MODE.disposable,
        runToken,
        port: deriveDisposablePort(runToken),
      })
      sharedClaim = yield* hostSync(() =>
        claimSharedResource({
          directory: leaseDirectoryPath,
          resourceKey: identity.label,
          runId,
          identity,
          owner,
          isProcessAlive: ownerIsAlive,
        })
      )
    }
    if (sharedClaim.decision === 'refused') {
      return yield* Effect.fail(
        new Error(`the integration resource is not available: ${sharedClaim.reason}`)
      )
    }
  }

  // The lease is this run's own record of what it owns. The mode it records is
  // the mode this run actually ended up in, which is not always the mode it
  // asked for: a run that could not take the shared instance took one of its
  // own, and the record has to say so.
  const claim = yield* hostSync(() =>
    claimResource({
      directory: leaseDirectoryPath,
      runId,
      mode: identity.mode,
      identity,
      owner,
      isProcessAlive: ownerIsAlive,
    })
  )
  if (claim.decision === 'refused') {
    // The run's own record says something else, so the run owns nothing here.
    if (sharedClaim?.decision === 'granted') {
      // The claim is released with the token it was issued with, so the release is
      // a release by the holder. A release that fails — whether it reports a
      // refusal or throws — is reported on its own, and it does not replace the
      // refusal that is stopping this run: that refusal is the reason the run
      // stops, and a claim left behind is evidence of it.
      const grantedToken = sharedClaim.claim!.token
      yield* hostSync(() =>
        releaseSharedResource({
          directory: leaseDirectoryPath,
          resourceKey: identity.label,
          runId,
          identity,
          token: grantedToken,
        })
      ).pipe(
        Effect.tap((released) =>
          Effect.sync(() => {
            if (!released.released) {
              console.error(`the shared claim was not released: ${released.reason}`)
            }
          })
        ),
        Effect.catch((failure) =>
          Effect.sync(() => {
            console.error(
              `the shared claim could not be released: ${(failure.original as Error).message}`
            )
          })
        )
      )
    }
    return yield* Effect.fail(
      new Error(`the integration resource is not available: ${claim.reason}`)
    )
  }
  lease = claim.lease!

  // The lane's own instance answers on the port its identity names.
  const localDatabaseEnvironment = {
    DATABASE_URL: `postgresql://adea_local_app:adea_local_app@127.0.0.1:${identity.port}/adea?sslmode=disable`,
    DATABASE_URL_UNPOOLED: `postgresql://adea_local_app:adea_local_app@127.0.0.1:${identity.port}/adea?sslmode=disable`,
    DATABASE_MIGRATION_URL: `postgresql://adea_local_migration:adea_local_migration@127.0.0.1:${identity.port}/adea?sslmode=disable`,
  }
  const localAuthDatabaseUrl = `postgresql://adea_local_admin:adea_local_admin@127.0.0.1:${identity.port}/adea?sslmode=disable`

  // The migration-snapshot capture proofs need a disposable PostgreSQL scratch database per run; the
  // provisioning helper in capture-provisioning.ts starts and always removes it.

  if (usesExplicitDatabase) {
    const missingVariables = ['DATABASE_URL_UNPOOLED', 'DATABASE_MIGRATION_URL'].filter(
      (name) => !process.env[name]
    )
    if (missingVariables.length > 0) {
      return yield* Effect.fail(
        new Error(
          `${missingVariables.join(', ')} ${missingVariables.length === 1 ? 'is' : 'are'} required when DATABASE_URL is supplied; use an isolated test target`
        )
      )
    }
  }

  const environment: NodeJS.ProcessEnv = usesExplicitDatabase
    ? { ...process.env }
    : { ...process.env, ...localDatabaseEnvironment }
  yield* hostSync(() => assertLocalTestTargets(environment))

  // The runner is the sole owner of signal handling for every database path.
  // Integration tests run in their own process group, so signal handling must
  // wait for that group to exit before cleaning any resources the run owns.
  attachRunnerCleanup()

  const runBodyEffect = Effect.gen(function* () {
    // Integration runs independently from the workspace build.
    yield* run('bun', ['run', '--cwd', 'packages/types', 'build'], process.env)
    yield* run('bun', ['run', '--cwd', 'packages/auth', 'build'], process.env)
    // The joined Sim acceptance imports the hosted service's server modules, and those import the
    // compiled Sim bridge. The spatial package's export map names its compiled entry, so a clean
    // checkout has to build the spatial package before the suites run or the import cannot resolve
    // and the joined acceptance never runs. Like the builds above, this keeps integration runnable
    // independently from a workspace-wide `vp run` build.
    yield* run('bun', ['run', '--cwd', 'packages/spatial', 'build'], process.env)
    // API regression cases exercise the production server handler through the
    // compiled database entry, with the explicit server-only runtime condition.
    yield* run('bun', ['run', '--cwd', 'packages/db', 'build'], process.env)
    // Package-level deletion tests and route-flow tests import the web server's compiled API client.
    yield* run('bun', ['run', '--cwd', 'packages/api-client', 'build'], process.env)
    const postgresWasRunning =
      !usesExplicitDatabase && (yield* runningComposeServicesEffect()).includes('postgres')
    if (!usesExplicitDatabase && !postgresWasRunning) {
      // Acquire cleanup ownership before startup: a failed health wait may leave a container.
      startedLocalPostgres = true
      startingLocalPostgres = true
      yield* hostNative(async () => {
        await composeUpPostgres()
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            startingLocalPostgres = false
          })
        )
      )
    }

    yield* run('node', ['scripts/database/database-health.ts'], environment)
    yield* run('bun', ['run', '--cwd', 'packages/db', 'db:verify'], environment)
    // A remote database serves 50-150ms roundtrips (vs sub-millisecond local
    // Postgres) and the heavier integration cases issue hundreds of queries in
    // sequence. Measured: `read-state-search.test.ts` issues ~270 sequential
    // round-trips for a single test, so at the documented 50-150ms range that
    // one test legitimately needs 13.5s-40.6s. A single 30s ceiling therefore
    // failed the upper half of the very range this comment documents.
    //
    // So the ceiling follows the target: sub-millisecond loopback keeps the
    // fast signal that catches hung code, while an explicitly supplied remote
    // target gets a ceiling sized to its own latency. Both still terminate.
    const remoteTarget = usesExplicitDatabase
    const timeoutMs = remoteTarget
      ? Number(process.env.ADEA_INTEGRATION_TIMEOUT_MS ?? 120_000)
      : Number(process.env.ADEA_INTEGRATION_TIMEOUT_MS ?? 30_000)
    // The self-hosted auth lifecycle is proven here, against the real instance
    // this lane owns: the suite signs a user up, reads the session back, revokes
    // it and proves the persisted session is gone. The suite skips itself when
    // the variable is absent, so a run that skipped is refused rather than
    // reported as a pass.
    //
    // An explicit target owns no loopback instance, so the lifecycle is not
    // proven there. That is stated rather than hidden: this lane did not prove
    // the lifecycle, and it does not claim it.
    // A CI service database is an instance this job alone owns, reached through a loopback forward,
    // so the job hands over its administrative URL and the lifecycle is proven there as it is
    // against the Compose instance. proveSelfHostedAuthLifecycle refuses a non-loopback URL.
    const serviceAdminUrl =
      process.env.ADEA_INTEGRATION_SERVICE_DATABASE === '1'
        ? process.env.ADEA_INTEGRATION_SERVICE_ADMIN_URL
        : undefined
    if (usesExplicitDatabase && !serviceAdminUrl) {
      console.warn(
        'the self-hosted auth lifecycle was not proven: this run uses an explicit target and owns no loopback instance'
      )
    } else {
      yield* hostSync(() =>
        proveSelfHostedAuthLifecycle(
          (name, args, commandEnvironment) => {
            const result = spawnSync(name, [...args], {
              cwd: root,
              encoding: 'utf8',
              env: commandEnvironment,
              stdio: ['ignore', 'pipe', 'pipe'],
              timeout: Math.max(timeoutMs, 120_000),
            })
            if (result.error) throw result.error
            return {
              status: result.status ?? 1,
              stdout: result.stdout ?? '',
              stderr: result.stderr ?? '',
            }
          },
          { databaseUrl: serviceAdminUrl ?? localAuthDatabaseUrl }
        )
      )
      console.log(
        `the self-hosted auth lifecycle was proven against the ${serviceAdminUrl ? "job's service" : 'local'} instance`
      )
    }
    // The PostgreSQL-backed auth suites and the scoped-migration suite create and drop their own
    // roles, schemas and databases, so they need an administrative URL on a loopback instance this
    // lane alone owns, and they skip themselves without one. They skipped in every CI job (48 tests
    // in adea pipeline 3073478303). The same rule as the lifecycle proof above applies: the Compose
    // instance or the job's own service qualifies, an explicit target does not. A value the caller
    // already set is left alone.
    const ownedAdminUrl =
      usesExplicitDatabase && !serviceAdminUrl
        ? undefined
        : withoutDisabledTls(serviceAdminUrl ?? localAuthDatabaseUrl)
    // The backup-and-restore suite connects its application driver with `sslmode=require`, and this
    // lane's instance has no TLS. The disposable PostgreSQL proof owns that suite: it runs it on its
    // certificate-verified instance and refuses a run that skipped (proveBackupRestore in
    // scripts/database/disposable-postgres-ci.ts). Here it would now fail instead of skip, so it is left to
    // that proof rather than run without the TLS it asserts.
    const leftToTlsProof = new Set<string>()
    if (ownedAdminUrl) {
      environment.AUTH_POSTGRES_TEST_URL ??= ownedAdminUrl
      environment.SCOPED_MIGRATION_TEST_ADMIN_URL ??= ownedAdminUrl
      // Only when the URL is this lane's own. A caller who set AUTH_POSTGRES_TEST_URL chose the
      // instance, which may have TLS, so the suite runs against it.
      if (environment.AUTH_POSTGRES_TEST_URL === ownedAdminUrl) {
        for (const suite of plan.packageFiles) {
          if (!TLS_PROOF_OWNED_SUITES.includes(suite)) continue
          leftToTlsProof.add(suite)
          console.log(
            `${suite} is run by the disposable PostgreSQL proof, which has TLS; not run here`
          )
        }
      }
    } else {
      console.warn(
        'the PostgreSQL-backed auth and scoped-migration suites will skip: this run uses an explicit target and owns no loopback instance'
      )
    }
    // Test-only provisioning for the capture proofs, independent of DATABASE_URL
    // (see startCaptureProvisioning). Without docker the proofs skip cleanly;
    // with docker a failed provisioning fails the lane instead of silently
    // shrinking the coverage the capture file exists to prove.
    yield* hostSync(() => {
      captureProvisioning = startCaptureProvisioning(
        (handle) => {
          captureProvisioning = handle
        },
        // The runner's signal handler aborts and reaps the integration child
        // before cleanup. A second handler here would stop the capture database
        // first while that child could still be using it.
        { manageSignals: false }
      )
    })
    if (captureProvisioning) {
      environment[captureProvisioningDatabaseUrlVariable] = captureProvisioning.databaseUrl!
    } else if (
      process.env.ADEA_INTEGRATION_SERVICE_DATABASE === '1' &&
      environment[captureProvisioningDatabaseUrlVariable]
    ) {
      // A CI job without Docker supplies its own throwaway capture instance (a per-job service).
      console.log(`${captureProvisioningDatabaseUrlVariable} is the job's own capture service`)
    } else {
      console.warn(
        `Docker is unavailable; ${captureProvisioningDatabaseUrlVariable} is not provisioned and the migration-snapshot capture proofs will skip`
      )
    }

    yield* runTest(
      'bun',
      [
        '--conditions=react-server',
        'test',
        '--timeout',
        String(timeoutMs),
        ...junitArgs('packages'),
        ...plan.packageFiles
          .filter((file) => !leftToTlsProof.has(file))
          .map((file) => resolve(root, file)),
      ],
      environment
    )
    if (plan.routeFiles.length > 0) {
      // Data consumers import packages/data/src, whose state dependency resolves
      // through its compiled package entry under the react-server condition.
      yield* run('bun', ['run', '--cwd', 'packages/state', 'build'], process.env)
      // The apps/web route-flow tests run under the react-server export condition, which the runner
      // supplies: the route modules carry the `server-only` marker and cannot initialize under bun's
      // default conditions. The shared database environment and the same latency-sized ceiling apply.
      // These files install different `mock.module` route/auth seams, so per-file workers keep the
      // route contracts and their module registries from leaking into one another.
      // Route modules reach `.tsx` through `@adea-ai/data` and the workspace UI. Bun's default JSX transform compiles those as
      // automatic dev JSX, which solid-js cannot link (no `jsxDEV`), so this run loads the same Solid transform
      // the package `test` scripts pass with `--preload` (the root bunfig preload line is pinned by the target guard).
      yield* runTest(
        'bun',
        [
          'test',
          // One worker per CPU the job really has (ADEA_CI_CPUS in CI), not per CPU bun sees.
          `--parallel=${ciCpus()}`,
          '--conditions=react-server',
          '--preload',
          '@adea-ai/ui/testing/solid-transform',
          '--timeout',
          String(timeoutMs),
          ...junitArgs('routes'),
          ...plan.routeFiles.map((file) => resolve(root, file)),
        ],
        environment
      )
    }
  })

  yield* runBodyEffect.pipe(
    Effect.catch((failure) => {
      primaryFailure = failure instanceof HostOperationFailure ? failure.original : failure
      return Effect.void
    }),
    Effect.ensuring(
      Effect.sync(() => {
        cleanupResources()
      })
    )
  )
  if (interruptedSignal) return
  if (primaryFailure !== undefined) {
    return yield* Effect.fail(new HostOperationFailure(primaryFailure))
  }
})

const runnerHost = {
  get exitCode() {
    return process.exitCode
  },
  set exitCode(code: NodeJS.Process['exitCode']) {
    process.exitCode = code
  },
  on(signal: 'SIGINT' | 'SIGTERM', handler: () => void) {
    mainSignalListeners.push([signal, handler])
    process.on(signal, handler)
  },
  off(signal: 'SIGINT' | 'SIGTERM', handler: () => void) {
    process.off(signal, handler)
  },
}

await runHostMain(mainEffect, runnerHost)
if (interruptedSignal) terminateOnSignal()

// Compose startup is asynchronous and may be interrupted after creating the service.
// Keep one runner-owned signal handler across owned, reused, and caller-provided
// database paths so a signal always stops the detached test process before cleanup.
function attachRunnerCleanup() {
  process.on('exit', (code: number | undefined): void => {
    cleanupResources()
    if (code === 0 && primaryFailure) process.exitCode = 1
  })
  signalListeners = (['SIGINT', 'SIGTERM'] as const).map((signal) => [
    signal,
    () => {
      interruptedSignal ??= signal
      startupAbort.abort(new Error(`integration runner interrupted by ${signal}`))
      // Await startup cancellation/reaping before stop: otherwise Compose could
      // create the service after teardown has already completed.
      if (startingLocalPostgres) return
      if (activeTestAbort) {
        activeTestAbort.abort()
        return
      }
      cleanupResources()
      terminateOnSignal()
    },
  ])
  for (const [signal, listener] of signalListeners) process.on(signal, listener)
}

function terminateOnSignal() {
  for (const [name, listener] of mainSignalListeners) process.off(name, listener)
  for (const [name, listener] of signalListeners) process.off(name, listener)
  process.kill(process.pid, interruptedSignal)
}

function cleanupResources() {
  if (startedLocalPostgres) {
    // Clear ownership before stopping so exit/signal teardown cannot stop it twice.
    startedLocalPostgres = false
    try {
      const ownedCleanupPlan = planCleanup({
        lease,
        expectedIdentity: identity,
        ownership,
        startedByThisRun: true,
        ownerPid: process.pid,
        retainedPaths: [root],
      })
      applyCleanupPlan(
        childExitUnconfirmed
          ? {
              ...ownedCleanupPlan,
              decision: CLEANUP_DECISION.retain,
              reason: 'integration-test-child-exit-unconfirmed',
              resources: [
                ...ownedCleanupPlan.resources.map((resource) => ({
                  ...resource,
                  action: 'retained',
                  reason: 'test child exit unconfirmed',
                  verifiedAbsent: null,
                })),
                ...(captureProvisioning
                  ? [
                      {
                        kind: 'container',
                        name: captureProvisioning.containerName,
                        action: 'retained',
                        reason: 'test child exit unconfirmed',
                        verifiedAbsent: null,
                      },
                    ]
                  : []),
              ],
            }
          : ownedCleanupPlan
      )
    } catch (error) {
      console.error(`the integration resource cleanup failed: ${(error as Error).message}`)
      primaryFailure ??= error
    }
  } else if (!cleanupSettled) {
    // This run started nothing, so there is nothing of its own to remove. The
    // receipt still says so, because a run that kept a resource has to record
    // that it kept it.
    try {
      const unstartedPlan = planCleanup({
        lease,
        expectedIdentity: identity,
        ownership,
        startedByThisRun: false,
        ownerPid: process.pid,
        retainedPaths: [root],
      })
      const retained = unstartedPlan
      applyCleanupPlan(
        childExitUnconfirmed && captureProvisioning
          ? {
              ...retained,
              resources: [
                ...retained.resources,
                {
                  kind: 'container',
                  name: captureProvisioning.containerName,
                  action: 'retained',
                  reason: 'test child exit unconfirmed',
                  verifiedAbsent: null,
                },
              ],
            }
          : retained
      )
    } catch (error) {
      console.error(`the integration resource cleanup failed: ${(error as Error).message}`)
      primaryFailure ??= error
    }
  }
  if (captureProvisioning && childExitUnconfirmed) {
    captureProvisioning.retain()
    console.error(
      `retained capture provisioning container ${captureProvisioning.containerName}: test child exit unconfirmed`
    )
    captureProvisioning = null
  }
  if (captureProvisioning) {
    const handle = captureProvisioning
    captureProvisioning = null
    try {
      handle.stop()
    } catch (error) {
      console.error(
        `removing the capture provisioning container failed: ${(error as Error).message}`
      )
      primaryFailure ??= error
    }
  }
}

// Reads the Compose project a resource belongs to.
//
// A name is not an ownership proof. Compose labels every resource it creates
// with the project it created it for, so the label is what says whether a
// container or a volume is this run's. A resource whose label cannot be read
// is not owned either: an unreadable label is an unknown owner, and an unknown
// owner is never removed.
function composeProjectOfEffect(kind: string, name: string) {
  return hostSync(() => {
    const label = '{{index .Labels "com.docker.compose.project"}}'
    const args =
      kind === 'container'
        ? ['inspect', '--format', '{{index .Config.Labels "com.docker.compose.project"}}', name]
        : kind === 'network'
          ? ['network', 'inspect', '--format', label, name]
          : ['volume', 'inspect', '--format', label, name]
    const result = runBounded('docker', args, { spawnSync, timeoutMs: 30_000 })
    if (result.status !== 0) return null
    const project = result.stdout.trim()
    return project === '' ? null : project
  })
}

// Applies a cleanup plan and records what actually happened.
//
// The receipt separates the child's exit from the resources' fate: a suite
// that failed is not a failed cleanup, a resource that was retained is not a
// removed one, and a removal that could not be confirmed never counts as
// absent.
function applyCleanupPlanEffect(cleanupPlan: ReturnType<typeof planCleanup> | RetainedCleanupPlan) {
  return Effect.gen(function* () {
    const errors: string[] = []
    let resources = cleanupPlan.resources

    if (
      cleanupPlan.decision === CLEANUP_DECISION.stop ||
      cleanupPlan.decision === CLEANUP_DECISION.retain
    ) {
      const updatedResources = []
      for (const resource of resources) {
        if (resource.action !== 'stopped') {
          updatedResources.push(resource)
          continue
        }
        const result = yield* hostSync(() =>
          spawnSync('docker', composeArgs('stop', 'postgres'), {
            cwd: root,
            env: { ...process.env, ADEA_POSTGRES_PORT: identity.port },
            stdio: 'inherit',
            timeout: 30_000,
            killSignal: 'SIGKILL',
          })
        )
        if (result.error) {
          errors.push(`stopping the owned container failed: ${result.error.message}`)
          updatedResources.push({ ...resource, verifiedAbsent: null })
          continue
        }
        if (result.status !== 0) {
          const outcome = result.signal ? `signal ${result.signal}` : `exit code ${result.status}`
          errors.push(`stopping the owned container failed with ${outcome}`)
          updatedResources.push({ ...resource, verifiedAbsent: null })
          continue
        }
        // A stopped container is still there. The receipt says it was stopped,
        // not that it is gone.
        updatedResources.push({ ...resource, verifiedAbsent: false })
      }
      resources = updatedResources
    }

    if (cleanupPlan.decision === CLEANUP_DECISION.remove) {
      // Only Docker objects carry a project label. The database and the isolated
      // test data inside it travel with the volume, so they are removed with it
      // and are never looked for on their own.
      const dockerKinds = ['container', 'volume', 'network']
      const removable = resources.filter(
        (resource) => resource.action === 'removed' && dockerKinds.includes(resource.kind!)
      )
      const foreign: typeof removable = []
      for (const candidate of removable) {
        const project = yield* composeProjectOfEffect(candidate.kind!, candidate.name!)
        if (project !== identity.project) {
          foreign.push(candidate)
          errors.push(
            `the ${candidate.kind} ${candidate.name} does not carry this run's project label, so it was not removed`
          )
        }
      }
      const owned = removable.filter((resource) => !foreign.includes(resource))
      const removal = yield* hostSync(() =>
        cleanupOwnedResources({
          // A resource the plan marked `removed` is one Docker named.
          containers: owned.filter((resource) => resource.kind === 'container').map((r) => r.name!),
          volumes: owned.filter((resource) => resource.kind === 'volume').map((r) => r.name!),
          removeContainer: (name: string) => ['rm', '--force', name],
          run: (args: readonly string[]) =>
            runBounded('docker', args, { spawnSync, timeoutMs: 60_000 }),
        })
      )
      for (const error of removal.errors) errors.push(error)

      // The network holds the container's endpoint, so it is removed after the
      // container, and its absence is confirmed rather than assumed.
      const networkRemoved = new Set<string>()
      if (owned.some((resource) => resource.kind === 'network')) {
        const networkRemoval = yield* hostSync(() =>
          runBounded('docker', ['network', 'rm', identity.network!], {
            spawnSync,
            timeoutMs: 60_000,
          })
        )
        if (networkRemoval.timedOut) {
          errors.push(`removing the owned network timed out`)
        } else if (networkRemoval.status !== 0) {
          errors.push(`removing the owned network failed with exit code ${networkRemoval.status}`)
        } else {
          const absent = yield* hostSync(() =>
            runBounded('docker', ['network', 'inspect', identity.network!], {
              spawnSync,
              timeoutMs: 30_000,
            })
          )
          // Only a confirmed not-found is an absence. A timeout, a refused call
          // or a daemon that cannot answer leaves the state unknown, and an
          // unknown state is never a confirmed removal.
          if (absent.status === 0) {
            errors.push(`the owned network is still present: ${identity.network}`)
          } else if (ABSENT_NETWORK.test(absent.stderr ?? '')) {
            networkRemoved.add(identity.network!)
          } else {
            errors.push(
              `the absence of the owned network could not be confirmed: ${identity.network}`
            )
          }
        }
      }

      resources = resources.map((resource) => {
        if (resource.action !== 'removed') return resource
        if (foreign.includes(resource)) {
          return { ...resource, action: 'refused', reason: 'foreign', verifiedAbsent: null }
        }
        if (resource.kind === 'network') {
          return networkRemoved.has(resource.name!)
            ? { ...resource, verifiedAbsent: true }
            : {
                ...resource,
                action: 'unknown',
                reason: 'the absence could not be confirmed',
                verifiedAbsent: null,
              }
        }
        if (resource.kind === 'container' || resource.kind === 'volume') {
          // A removal that was attempted is not a removal that happened: the
          // receipt only says removed when the absence was confirmed.
          return removal.remaining.includes(resource.name!)
            ? {
                ...resource,
                action: 'unknown',
                reason: 'the absence could not be confirmed',
                verifiedAbsent: null,
              }
            : { ...resource, verifiedAbsent: true }
        }
        // The database and the isolated test data live in the volume. When the
        // volume was refused, they were not removed either, and the receipt
        // says so rather than claiming a removal that did not happen.
        if (foreign.some((refused) => refused.kind === 'volume')) {
          return { ...resource, action: 'refused', reason: 'foreign', verifiedAbsent: null }
        }
        return removal.remaining.includes(identity.volume!)
          ? {
              ...resource,
              action: 'unknown',
              reason: 'the absence could not be confirmed',
              verifiedAbsent: null,
            }
          : { ...resource, verifiedAbsent: true }
      })
    }

    // The shared claim is released with the cleanup, so the next sequential run
    // can take the instance it was using. A claim that cannot be released is
    // reported: the next run will find an owner that is gone and will say so.
    if (sharedClaim?.decision === 'granted') {
      const grantedToken = sharedClaim.claim!.token
      const released = yield* hostSync(() =>
        releaseSharedResource({
          directory: leaseDirectoryPath,
          resourceKey: identity.label,
          runId,
          identity,
          token: grantedToken,
        })
      )
      if (!released.released) {
        errors.push(`the shared claim was not released: ${released.reason}`)
      }
    }

    const receipt = cleanupReceipt({
      lease,
      decision: cleanupPlan.decision,
      reason: cleanupPlan.reason,
      resources,
      child: lastChildOutcome,
      errors,
    })
    // The durable receipt is what a later run reads, so the settlement has to be
    // confirmed. If the receipt could not be stored, the cleanup is not settled,
    // and the lane says so rather than claiming a settled cleanup it cannot
    // prove. The failure is reported on its own: the refusal or error that
    // stopped the run stays the reason the run stopped.
    const settled = yield* hostSync(() =>
      releaseLease({ directory: leaseDirectoryPath, runId, receipt })
    )
    if (!settled) {
      // The receipt holds a copy of the errors, so appending to it records the settlement
      // failure without changing the list this run already reported.
      ;(receipt.errors as unknown[]).push('the lease receipt was not stored')
    }
    if (errors.length === 0 && settled) {
      cleanupSettled = true
    }
    console.log(`the integration resource receipt: ${summariseReceipt(receipt)}`)
    if (errors.length > 0 || !settled) {
      const reasons = [...errors]
      if (!settled) reasons.push('the lease receipt was not stored')
      return yield* Effect.fail(
        new Error(`the integration resource cleanup did not complete: ${reasons.join('; ')}`)
      )
    }
  })
}

function applyCleanupPlan(cleanupPlan: ReturnType<typeof planCleanup> | RetainedCleanupPlan): void {
  runHostSync(applyCleanupPlanEffect(cleanupPlan))
}
