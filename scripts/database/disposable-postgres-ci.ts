// A bounded, database-only CI proof over a disposable PostgreSQL instance.
//
// This lane is additive. It provisions its own loopback-only, digest-pinned
// PostgreSQL container, proves against it and removes it. Every other job,
// gate, secret and target in the repository is outside this lane and is left
// exactly as it is.
//
// The proof keeps the ordering the shared checks already have: the role probe,
// the Drizzle journal check, the migration verifier, the `DATABASE_URL`
// presence check and the migration integration test run in the same sequence
// against the same three canonical URLs. It adds what a disposable instance
// can prove that a hosted branch was never asked for: an encrypted connection
// the server itself reports, the canonical runtime/migration role boundary,
// and the merged auth schema initializer applying once and replaying as a
// no-op.
//
// Every database step here is provider-neutral. The module holds no credential,
// no hosted endpoint and no production target: it starts a container on the
// loopback interface, and it removes only the container it created. Nothing it
// prints carries a password, a credential-bearing URL, a cookie or a token.

import { Cause, Effect, Exit, Option, Result } from 'effect'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
} from '../tooling/host-effect.ts'
import {
  SELF_HOSTED_AUTH_LIFECYCLE_TEST,
  proveSelfHostedAuthLifecycle,
} from '../checks/auth/self-hosted-auth-lifecycle'

/** The canonical migration role the repository's canonical boundary fixture uses. */
export const CANONICAL_MIGRATION_ROLE = 'adea_local_migration'

/** The canonical runtime role the repository's canonical boundary fixture uses. */
export const CANONICAL_RUNTIME_ROLE = 'adea_local_app'

/** The database the proof owns. It is created for the run and dropped with it. */
export const PROOF_DATABASE = 'adea_ci_proof'

/** The schema the merged auth schema initializer owns. */
export const PROOF_AUTH_SCHEMA = 'auth_ci'

/** The only interface the disposable instance is published on. */
export const LOOPBACK_HOST = '127.0.0.1'

/** The application schema the canonical boundary fixture creates. */
const PROOF_APP_SCHEMA = 'app'

/** The transport modes the repository accepts for an encrypted connection. */
export const TLS_MODES = ['require', 'verify-ca', 'verify-full'] as const

/**
 * The checks the hosted lane runs, in the hosted lane's order.
 *
 * `assert-url-present` is the hosted lane's `test -n "$DATABASE_URL"` step: the
 * environment must name the database before the integration test runs. The
 * order is part of the contract, so it is data rather than a sequence of calls.
 */
export type ProofStep =
  | { readonly kind: 'command'; readonly command: string; readonly args: readonly string[] }
  | { readonly kind: 'assert-url-present'; readonly name: string }

export const PROOF_MIGRATION_STEPS: readonly ProofStep[] = [
  { kind: 'command', command: 'node', args: ['scripts/database/database-health.ts'] },
  {
    kind: 'command',
    command: 'bun',
    args: ['--no-env-file', 'run', '--cwd', 'packages/db', 'db:check'],
  },
  {
    kind: 'command',
    command: 'bun',
    args: ['--no-env-file', 'run', '--cwd', 'packages/db', 'db:verify'],
  },
  { kind: 'assert-url-present', name: 'DATABASE_URL' },
  {
    kind: 'command',
    command: 'bun',
    args: [
      '--no-env-file',
      '--conditions=react-server',
      'test',
      'packages/db/tests/integration/migrations.test.ts',
    ],
  },
]

/** One command the proof ran, recorded for the receipt. */
export type ProofCommandRecord = {
  readonly command: string
  readonly args: readonly string[]
}

/** The result of one query against the disposable instance. */
export type ProofQueryResult = ReadonlyArray<Record<string, unknown>>

/** The URLs and role names the canonical boundary fixture provisioned. */
export type ProvisionedDatabase = {
  readonly migrationRole: string
  readonly migrationUrl: string
  readonly runtimeRole: string
  readonly runtimeUrl: string
  readonly unpooledUrl: string
}

/** The pending work one auth schema pass found, as the initializer reports it. */
type AuthSchemaWork = {
  readonly add: readonly string[]
  readonly create: readonly string[]
  readonly indexes: readonly string[]
}

/** What the merged auth schema initializer reports. */
export type AuthSchemaResult = {
  readonly applied: boolean
  readonly before: AuthSchemaWork
  readonly after?: AuthSchemaWork
}

/**
 * Everything the proof needs from its environment, injected so the proof can be
 * exercised without a container, a database or a network.
 */
export type DisposableProofDependencies = {
  /** True when a usable Docker daemon is reachable. */
  readonly dockerAvailable: () => boolean
  /** True when the host can generate the disposable server's TLS material. */
  readonly opensslAvailable: () => boolean
  /** Creates the owned container. Throws when the creation fails. */
  readonly createContainer: (input: {
    readonly name: string
    readonly password: string
    readonly image: string
    readonly startScript: string
  }) => void
  /** Runs one Docker command. */
  readonly docker: (
    args: readonly string[],
    what: string
  ) => { status: number; stdout: string; stderr: string }
  /** Writes the server certificate and key into `directory`. */
  readonly createCertificate: (directory: string) => void
  /** Creates the canonical roles, the owned database and the auth schema. */
  readonly provision: (input: {
    readonly adminUrl: string
    readonly authSchema: string
    readonly database: string
    readonly migrationRole: string
    readonly runtimeRole: string
  }) => Promise<ProvisionedDatabase>
  /** Runs the merged auth schema initializer. */
  readonly applyAuthSchema: (
    environment: Record<string, string | undefined>
  ) => Promise<AuthSchemaResult>
  /** Runs one command of the ordered migration checks. */
  readonly command: (
    command: string,
    args: readonly string[],
    environment: Record<string, string | undefined>
  ) => { status: number; stdout: string; stderr: string }
  /** Runs one statement against the disposable instance. */
  readonly query: (
    url: string,
    statement: string,
    parameters?: readonly unknown[]
  ) => Promise<ProofQueryResult>
  /** Removes the owned container. Throws when the removal fails. */
  readonly removeContainer: (name: string) => void
  /** The current time in milliseconds. */
  readonly now: () => number
  /** Waits for the given number of milliseconds. */
  readonly sleep: (milliseconds: number) => Promise<void>
}

/** The receipt the proof emits. It never carries a credential. */
export type DisposableProofReceipt = {
  readonly status: 'passed'
  readonly database: string
  readonly roles: { readonly runtime: string; readonly migration: string }
  readonly tls: {
    readonly serverSsl: string
    readonly sessionEncrypted: boolean
    readonly plaintextSessionEncrypted: boolean
  }
  readonly migrations: { readonly checks: readonly ProofCommandRecord[] }
  readonly auth: {
    readonly applied: boolean
    readonly created: readonly string[]
    readonly replayApplied: boolean
    readonly schema: string
  }
  /**
   * The self-hosted auth lifecycle, proved against the same owned instance.
   *
   * The suite is named so the receipt says what ran, and a run that skipped
   * or reported no passing case never reaches a receipt at all.
   */
  readonly authLifecycle: {
    readonly proved: true
    readonly suite: string
  }
  /** The kind of proof this receipt is. */
  readonly proofKind: 'disposable-postgres-proof'
  /**
   * The class of this run's evidence. It is stated by the caller, which knows
   * whether it provisioned a real instance, and a mocked run states that it
   * is simulated.
   */
  readonly evidence: 'local-disposable' | 'ci' | 'simulated'
  /**
   * The provenance of the checkout that produced this receipt: the exact
   * commit, whether the tree was clean and the source it was made from. A
   * receipt without it cannot name a reproducible artifact.
   */
  readonly checkout: {
    readonly sha: string
    readonly dirty: boolean | null
    readonly source: string
  }
  /**
   * The provenance of the tree the proof code came from. The proof runs the
   * code of the checkout it provisions, so this is the same tree, and the
   * recovery procedure reads both.
   */
  readonly module: {
    readonly sha: string
    readonly dirty: boolean | null
    readonly source: string
  }
}

/** The options the proof runs with. */
/**
 * Builds the receipt of a disposable PostgreSQL proof.
 *
 * The builder is exported so the receipt the proof publishes and the receipt
 * the recovery procedure consumes are built by the same code, and a test can
 * check that one satisfies the other.
 */
export function buildDisposableProofReceipt(input: {
  readonly tls: DisposableProofReceipt['tls']
  readonly checks: readonly ProofCommandRecord[]
  readonly auth: {
    readonly applied: boolean
    readonly created: readonly string[]
    readonly replayApplied: boolean
    readonly schema: string
  }
  readonly options: DisposableProofOptions
}): DisposableProofReceipt {
  return {
    status: 'passed',
    database: PROOF_DATABASE,
    roles: { runtime: CANONICAL_RUNTIME_ROLE, migration: CANONICAL_MIGRATION_ROLE },
    tls: input.tls,
    migrations: { checks: input.checks },
    proofKind: 'disposable-postgres-proof',
    evidence: input.options.evidence,
    checkout: input.options.checkout,
    module: input.options.module,
    auth: input.auth,
    authLifecycle: { proved: true, suite: SELF_HOSTED_AUTH_LIFECYCLE_TEST },
  }
}

export type DisposableProofOptions = {
  /** The digest-pinned image the disposable instance runs. */
  readonly image: string
  /** The name of the provider schema the auth initializer owns. */
  readonly authSchema: string
  /** The base URL the auth initializer validates. */
  readonly authBaseUrl: string
  /** The secret the auth initializer validates. */
  readonly authSecret: string
  /** The trusted origin the auth initializer validates. */
  readonly authTrustedOrigin: string
  /**
   * The provenance of the checkout the proof provisions and runs in. It is
   * read by the caller from the checkout itself, and the receipt carries it.
   */
  readonly checkout: {
    readonly sha: string
    readonly dirty: boolean | null
    readonly source: string
  }
  /**
   * The provenance of the tree the proof code came from.
   */
  readonly module: {
    readonly sha: string
    readonly dirty: boolean | null
    readonly source: string
  }
  /**
   * The class of this run's evidence. The caller states it, because the
   * caller knows whether it provisioned a real instance. The mocked harness
   * states `simulated`, so a mocked run is never recorded as a real database
   * proof.
   */
  readonly evidence: 'local-disposable' | 'ci' | 'simulated'
  /**
   * The CI job's own PostgreSQL service (scripts/database/db-proof-service.ts), used instead of a container
   * where there is no Docker socket. Its administrative URL is the encrypted loopback superuser URL
   * the job's forward serves, and its certificate is the one that server presents. When it is set,
   * no container, Docker command or certificate minting is involved: the service is created for the
   * job and removed with it.
   */
  readonly service?: {
    readonly adminUrl: string
    readonly certificatePath: string
  }
}

/** How long the instance may take to accept connections. */
const READINESS_TIMEOUT_MS = 60_000

/** How often the readiness probe is repeated. */
const READINESS_INTERVAL_MS = 1_000

/** The tables the merged auth schema initializer owns. */
const EXPECTED_AUTH_TABLES = ['account', 'session', 'user', 'verification'] as const

/**
 * The command that removes one owned container and the anonymous volumes
 * Docker created for it.
 *
 * `--volumes` removes the volumes attached to that one container. It is
 * scoped to the named container: it is not a prune, it never names a volume,
 * and it never removes a container it did not create. Without it, the pinned
 * image's anonymous data volume survives every run.
 */
export function containerRemovalCommand(name: string): string[] {
  return ['rm', '--force', '--volumes', name]
}

/** One mount of a container, as Docker reports it. */
export type ContainerMount = {
  readonly Destination?: string
  readonly Name?: string
  readonly Type?: string
}

/**
 * The volume Docker created for one container, read from that container's own
 * mounts. It names the volume so the caller can prove that exactly this
 * volume is gone afterwards, and that a volume belonging to another container
 * is untouched.
 */
export function ownedAnonymousVolume(mounts: readonly ContainerMount[]): string | null {
  for (const mount of mounts) {
    if (mount.Type === 'volume' && typeof mount.Name === 'string' && mount.Name.length > 0) {
      return mount.Name
    }
  }
  return null
}

/**
 * The container command. The official entrypoint runs as root before it drops
 * to the `postgres` user, so the certificate is copied into place and given to
 * the server user here, before the server starts with TLS enabled.
 */
export function disposableStartScript(certificateDirectory = '/certs'): string {
  return [
    `mkdir -p ${certificateDirectory} /tmp/incoming`,
    `cp /tmp/incoming/server.key /tmp/incoming/server.crt ${certificateDirectory}/`,
    `chown postgres:postgres ${certificateDirectory}/server.key ${certificateDirectory}/server.crt`,
    `chmod 600 ${certificateDirectory}/server.key`,
    `chmod 644 ${certificateDirectory}/server.crt`,
    `exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=${certificateDirectory}/server.crt -c ssl_key_file=${certificateDirectory}/server.key`,
  ].join(' && ')
}

/**
 * Removes every occurrence of a secret from text. The proof never prints a
 * password, but a driver or a database may echo one back inside an error, and
 * that error must not carry it out.
 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let redacted = text
  for (const secret of secrets) {
    if (secret.length === 0) continue
    redacted = redacted.split(secret).join('[redacted]')
  }
  return redacted
}

/**
 * The environment the ordered migration checks run in. Only the three canonical
 * URLs are added to a minimal inherited environment, so a developer's shell or
 * an agent's environment can never point the checks at a hosted database.
 */
export function proofEnvironment(
  provisioned: ProvisionedDatabase,
  inherited: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const environment: Record<string, string | undefined> = {}
  for (const name of ['PATH', 'TMPDIR', 'LANG']) {
    if (inherited[name]) environment[name] = inherited[name]
  }
  environment.DATABASE_URL = provisioned.runtimeUrl
  environment.DATABASE_URL_UNPOOLED = provisioned.unpooledUrl
  environment.DATABASE_MIGRATION_URL = provisioned.migrationUrl
  return environment
}

/**
 * Checks one canonical URL: it must name the loopback interface, carry exactly
 * one transport parameter, and that parameter must be the expected encrypted
 * mode.
 *
 * The hosted rules are unchanged and stay binding for a hosted host; a loopback
 * disposable instance is the one case where they would not apply, so the proof
 * asserts the requirement itself instead of inheriting it.
 */
export function assertLoopbackTlsUrl(
  value: string,
  name: string,
  expectedSslMode: (typeof TLS_MODES)[number] = 'require'
): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Error(`${name} must be a valid PostgreSQL URL`)
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error(`${name} must use the PostgreSQL protocol`)
  }
  if (url.hostname !== LOOPBACK_HOST) {
    throw new Error(`${name} must stay on the loopback interface`)
  }
  if (!url.username || !url.password) {
    throw new Error(`${name} must name a role and a password`)
  }
  for (const parameter of ['sslmode', 'ssl', 'sslrootcert', 'sslcert', 'sslkey']) {
    if (url.searchParams.getAll(parameter).length > 1) {
      throw new Error(`${name} must not repeat the ${parameter} parameter`)
    }
  }
  if (url.searchParams.has('sslmode') && url.searchParams.has('ssl')) {
    throw new Error(`${name} must not combine the sslmode and ssl parameters`)
  }
  if (url.searchParams.get('sslmode') !== expectedSslMode) {
    throw new Error(`${name} must use sslmode=${expectedSslMode}`)
  }
  return url
}

/** The same URL with TLS turned off, used to prove the encryption check bites. */
export function plaintextUrl(value: string): string {
  const url = new URL(value)
  url.searchParams.set('sslmode', 'disable')
  return url.toString()
}

/**
 * The URL the merged auth schema initializer connects with. The application
 * driver encrypts without verifying, exactly as the hosted lane does, but the
 * auth driver refuses to disable certificate verification, so the initializer
 * connects with the pinned certificate instead.
 */
export function authMigrationUrl(
  migrationUrl: string,
  certificatePath: string,
  authSchema: string
): string {
  const url = new URL(migrationUrl)
  url.searchParams.set('sslmode', 'verify-full')
  url.searchParams.set('sslrootcert', certificatePath)
  url.searchParams.set('options', `-c search_path=${authSchema}`)
  return url.toString()
}

function firstValue(rows: ProofQueryResult, column: string): unknown {
  const row = rows[0]
  if (!row) throw new Error(`the query returned no row for ${column}`)
  return row[column]
}

/**
 * PostgreSQL reports a boolean as `t`/`f` over the wire. The application
 * driver decodes it to a JavaScript boolean, while libpq keeps the text, so
 * both shapes are accepted.
 */
function isTrue(value: unknown): boolean {
  return value === true || value === 't'
}

function isFalse(value: unknown): boolean {
  return value === false || value === 'f'
}

function ownerOf(rows: ProofQueryResult, schema: string): string {
  const owner = firstValue(rows, 'owner')
  if (typeof owner !== 'string')
    throw new Error(`the ownership query returned no owner for ${schema}`)
  return owner
}

/** The teardown of the resources one run owns. */
export type OwnedContainerCleanup = {
  /** Detaches the signal listeners. Safe to call more than once. */
  readonly detach: () => void
  /**
   * Removes the owned container and the owned temporary material, each at most
   * once, and throws the first failure.
   */
  readonly teardown: () => void
}

/** How the owned container and the owned temporary material are removed. */
export type OwnedContainerCleanupOptions = {
  /** The name of the owned container. */
  readonly name: string
  /** Removes the owned container. Throws when the removal fails. */
  readonly remove: (name: string) => void
  /** Removes the owned temporary material, such as the certificate directory. */
  readonly removeTemporaryMaterial?: () => void
  /** Reports a cleanup failure without throwing it. */
  readonly reportFailure?: (message: string) => void
  /**
   * Re-raises the signal so the default action ends the process. The default
   * sends the signal to this process, which terminates it with a non-success
   * status.
   */
  readonly reRaise?: (signal: NodeJS.Signals) => void
}

function describeFailure(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure)
}

/**
 * Installs the teardown that removes the owned container and the owned
 * temporary material when the run is interrupted.
 *
 * The teardown is idempotent and never re-enters. The signal listener is
 * detached before the signal is re-raised, so the re-raised signal reaches the
 * default handler and ends the process the way the signal asked it to, instead
 * of running this handler again. A removal failure is reported, never thrown:
 * a throwing signal handler would escape the teardown, skip the re-raise and
 * turn an interrupted run into a successful exit.
 */
export function attachOwnedContainerCleanup(
  options: OwnedContainerCleanupOptions
): OwnedContainerCleanup {
  const reRaise = options.reRaise ?? ((signal: NodeJS.Signals) => process.kill(process.pid, signal))
  let handled = false
  let containerRemovalAttempted = false
  let materialRemovalAttempted = false

  const removeContainerOnce = (): unknown => {
    if (containerRemovalAttempted) return undefined
    containerRemovalAttempted = true
    try {
      options.remove(options.name)
      return undefined
    } catch (error) {
      return error
    }
  }

  const removeMaterialOnce = (): unknown => {
    if (materialRemovalAttempted) return undefined
    materialRemovalAttempted = true
    try {
      options.removeTemporaryMaterial?.()
      return undefined
    } catch (error) {
      return error
    }
  }

  // Both steps always run, so a failed container removal cannot leave the
  // temporary certificate material behind.
  const runSteps = (): unknown => {
    const containerFailure = removeContainerOnce()
    const materialFailure = removeMaterialOnce()
    if (containerFailure !== undefined) {
      if (materialFailure !== undefined) {
        options.reportFailure?.(
          `the temporary material cleanup also failed: ${describeFailure(materialFailure)}`
        )
      }
      return containerFailure
    }
    return materialFailure
  }

  function detach(): void {
    process.off('SIGINT', handler)
    process.off('SIGTERM', handler)
  }

  function handler(signal: NodeJS.Signals): void {
    // The teardown runs at most once, so a second signal cannot re-enter it.
    if (handled) return
    handled = true
    // Detach first: the re-raised signal must reach the default handler rather
    // than this one.
    detach()
    const failure = runSteps()
    if (failure !== undefined) {
      options.reportFailure?.(describeFailure(failure))
    }
    try {
      reRaise(signal)
    } catch (error) {
      options.reportFailure?.(`re-raising ${signal} failed: ${describeFailure(error)}`)
      // The interrupted run must not continue as if nothing had happened.
      process.exit(1)
    }
  }

  process.on('SIGINT', handler)
  process.on('SIGTERM', handler)

  return {
    detach,
    teardown: () => {
      detach()
      const failure = runSteps()
      if (failure !== undefined) throw failure
    },
  }
}

/**
 * The proof's dependencies as effects. A synchronous dependency runs as a host
 * operation and a Promise-returning one as a native operation, so each keeps
 * the error it failed with.
 */
type ProofEffects = ReturnType<typeof proofEffects>

function proofEffects(dependencies: DisposableProofDependencies) {
  return {
    raw: dependencies,
    dockerAvailable: () => hostSync(() => dependencies.dockerAvailable()),
    opensslAvailable: () => hostSync(() => dependencies.opensslAvailable()),
    createContainer: (input: Parameters<DisposableProofDependencies['createContainer']>[0]) =>
      hostSync(() => dependencies.createContainer(input)),
    docker: (args: readonly string[], what: string) =>
      hostSync(() => dependencies.docker(args, what)),
    createCertificate: (directory: string) =>
      hostSync(() => dependencies.createCertificate(directory)),
    provision: (input: Parameters<DisposableProofDependencies['provision']>[0]) =>
      hostNative(() => dependencies.provision(input)),
    applyAuthSchema: (environment: Record<string, string | undefined>) =>
      hostNative(() => dependencies.applyAuthSchema(environment)),
    command: (
      command: string,
      args: readonly string[],
      environment: Record<string, string | undefined>
    ) => hostSync(() => dependencies.command(command, args, environment)),
    query: (url: string, statement: string, parameters?: readonly unknown[]) =>
      hostNative(() => dependencies.query(url, statement, parameters)),
    now: () => hostSync(() => dependencies.now()),
    sleep: (milliseconds: number) => hostNative(() => dependencies.sleep(milliseconds)),
  }
}

/** The value a failed step failed with: its original error, a thrown defect included. */
function failureOf(cause: Cause.Cause<unknown>): unknown {
  const error = Cause.findErrorOption(cause)
  if (Option.isSome(error))
    return error.value instanceof HostOperationFailure ? error.value.original : error.value
  const defect = Cause.findDefect(cause)
  if (Result.isSuccess(defect)) return defect.success
  return Cause.squash(cause)
}

/** Waits until the CI service accepts an encrypted connection, and returns its URL. */
function waitForServiceEffect(effects: ProofEffects, adminUrl: string) {
  return Effect.gen(function* () {
    const deadline = (yield* effects.now()) + READINESS_TIMEOUT_MS
    for (;;) {
      const ready = yield* effects.query(adminUrl, 'select 1').pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false)
      )
      if (ready) return adminUrl
      if ((yield* effects.now()) >= deadline) {
        return yield* Effect.fail(new Error('the PostgreSQL service never became ready'))
      }
      yield* effects.sleep(READINESS_INTERVAL_MS)
    }
  })
}

/**
 * Starts the owned container from the minted certificate and returns its
 * administrative URL once the instance answers.
 */
function startOwnedContainerEffect(
  effects: ProofEffects,
  input: {
    readonly directory: string
    readonly containerName: string
    readonly password: string
    readonly image: string
  }
) {
  return Effect.gen(function* () {
    const { directory, containerName, password } = input
    yield* effects.createCertificate(directory)
    yield* effects.createContainer({
      name: containerName,
      password,
      image: input.image,
      startScript: disposableStartScript(),
    })

    const copied = yield* effects.docker(
      ['cp', `${directory}/.`, `${containerName}:/tmp/incoming`],
      'copying the TLS material into the disposable PostgreSQL instance'
    )
    if (copied.status !== 0) {
      return yield* Effect.fail(
        new Error('copying the TLS material into the disposable instance failed')
      )
    }

    const started = yield* effects.docker(
      ['start', containerName],
      'starting the disposable PostgreSQL instance'
    )
    if (started.status !== 0) {
      return yield* Effect.fail(new Error('starting the disposable PostgreSQL instance failed'))
    }

    const mapping = yield* effects.docker(
      ['port', containerName, '5432/tcp'],
      'reading the disposable instance port mapping'
    )
    if (mapping.status !== 0) {
      return yield* Effect.fail(new Error('reading the disposable instance port mapping failed'))
    }
    const port = mapping.stdout.trim().split(/\r?\n/).at(-1)?.split(':').at(-1)
    if (!port)
      return yield* Effect.fail(new Error('the disposable instance port mapping was unreadable'))

    const deadline = (yield* effects.now()) + READINESS_TIMEOUT_MS
    for (;;) {
      const probe = yield* effects.docker(
        ['exec', containerName, 'pg_isready', '-h', LOOPBACK_HOST, '-U', 'postgres'],
        'probing the disposable instance'
      )
      if (probe.status === 0) break
      if ((yield* effects.now()) >= deadline) {
        return yield* Effect.fail(
          new Error('the disposable PostgreSQL instance never became ready')
        )
      }
      yield* effects.sleep(READINESS_INTERVAL_MS)
    }

    return `postgresql://postgres:${password}@${LOOPBACK_HOST}:${port}/postgres?sslmode=require&connect_timeout=10`
  })
}

/**
 * Runs the disposable PostgreSQL proof.
 *
 * The proof fails loudly: an unavailable container runtime, a failed migration,
 * a refused privilege or a failed cleanup all fail the lane. It never reports a
 * skipped run as a pass.
 */
export const runDisposablePostgresProofEffect = (
  dependencies: DisposableProofDependencies,
  options: DisposableProofOptions
) =>
  Effect.gen(function* () {
    const effects = proofEffects(dependencies)
    const service = options.service
    if (service)
      yield* hostSync(() =>
        assertLoopbackTlsUrl(service.adminUrl, 'the service administrative URL')
      )
    if (!service && !(yield* effects.dockerAvailable())) {
      return yield* Effect.fail(
        new Error(
          'Docker is unavailable; the disposable PostgreSQL proof did not run and must not be reported as a pass'
        )
      )
    }
    if (!service && !(yield* effects.opensslAvailable())) {
      return yield* Effect.fail(
        new Error(
          'OpenSSL is unavailable; the disposable PostgreSQL proof cannot enable server-side TLS'
        )
      )
    }

    const containerName = `adea-ci-postgres-${randomBytes(6).toString('hex')}`
    const password = randomBytes(24).toString('hex')
    const directory = yield* hostSync(() => mkdtempSync(join(tmpdir(), 'adea-ci-postgres-')))
    const certificatePath = service?.certificatePath ?? join(directory, 'server.crt')
    const secrets = service ? [password, new URL(service.adminUrl).password] : [password]
    let materialRemoved = false
    const removeTemporaryMaterial = () => {
      if (materialRemoved) return
      materialRemoved = true
      rmSync(directory, { recursive: true, force: true })
    }
    // The teardown is installed before the container exists, so an interruption
    // during the setup removes the temporary material too. The container removal
    // tolerates a container that was never created.
    const cleanup = attachOwnedContainerCleanup({
      name: containerName,
      // A service is removed by the CI job, not by the proof.
      remove: (name) => (service ? undefined : dependencies.removeContainer(name)),
      removeTemporaryMaterial,
      reportFailure: (message) => {
        console.error(`the disposable PostgreSQL cleanup failed: ${message}`)
      },
    })

    const body = Effect.gen(function* () {
      const adminUrl = service
        ? yield* waitForServiceEffect(effects, service.adminUrl)
        : yield* startOwnedContainerEffect(effects, {
            directory,
            containerName,
            password,
            image: options.image,
          })
      const provisioned = yield* effects.provision({
        adminUrl,
        authSchema: options.authSchema,
        database: PROOF_DATABASE,
        migrationRole: CANONICAL_MIGRATION_ROLE,
        runtimeRole: CANONICAL_RUNTIME_ROLE,
      })
      if (
        provisioned.migrationRole !== CANONICAL_MIGRATION_ROLE ||
        provisioned.runtimeRole !== CANONICAL_RUNTIME_ROLE
      ) {
        return yield* Effect.fail(
          new Error('the proof must use the canonical runtime and migration roles')
        )
      }
      yield* hostSync(() => {
        assertLoopbackTlsUrl(provisioned.runtimeUrl, 'DATABASE_URL')
        assertLoopbackTlsUrl(provisioned.unpooledUrl, 'DATABASE_URL_UNPOOLED')
        assertLoopbackTlsUrl(provisioned.migrationUrl, 'DATABASE_MIGRATION_URL')
      })

      const environment = proofEnvironment(provisioned)
      const tls = yield* proveServerSideTlsEffect(effects, provisioned)
      yield* proveRoleBoundaryEffect(effects, provisioned, options)
      const checks = yield* runOrderedMigrationChecksEffect(effects, environment, secrets)
      yield* proveRuntimeDmlEffect(effects, provisioned)
      const auth = yield* proveAuthSchemaInitializationEffect(effects, provisioned, options, {
        authMigrationUrl: authMigrationUrl(
          provisioned.migrationUrl,
          certificatePath,
          options.authSchema
        ),
      })
      yield* proveAuthLifecycleEffect(effects, { adminUrl, certificatePath })
      yield* proveBackupRestoreEffect(effects, { adminUrl, certificatePath }, secrets)

      return buildDisposableProofReceipt({
        tls,
        checks,
        auth: {
          applied: auth.applied,
          created: auth.created,
          replayApplied: auth.replayApplied,
          schema: options.authSchema,
        },
        options,
      })
    })

    // The teardown runs however the body ends, an interruption included.
    return yield* Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const outcome = yield* Effect.exit(restore(body))
        const bodyError = Exit.isFailure(outcome) ? failureOf(outcome.cause) : undefined

        let cleanupError: unknown
        try {
          cleanup.teardown()
        } catch (error) {
          cleanupError = error
        }
        try {
          // The teardown already removed it when it ran; this covers a run that
          // failed before the teardown could.
          removeTemporaryMaterial()
        } catch (error) {
          if (cleanupError === undefined) cleanupError = error
        }

        if (Exit.isFailure(outcome) && Cause.hasInterruptsOnly(outcome.cause)) {
          return yield* Effect.interrupt
        }
        if (bodyError !== undefined && cleanupError !== undefined) {
          return yield* Effect.fail(
            new Error(
              `the disposable PostgreSQL proof failed: ${redactSecrets(String(bodyError), secrets)}; cleanup also failed: ${redactSecrets(String(cleanupError), secrets)}`
            )
          )
        }
        if (bodyError !== undefined) {
          return yield* Effect.fail(
            new Error(
              `the disposable PostgreSQL proof failed: ${redactSecrets(String(bodyError), secrets)}`
            )
          )
        }
        if (cleanupError !== undefined) {
          return yield* Effect.fail(
            new Error(
              `the disposable PostgreSQL proof could not clean up its container: ${redactSecrets(String(cleanupError), secrets)}`
            )
          )
        }
        return (outcome as Exit.Success<DisposableProofReceipt>).value
      })
    )
  })

/** Runs the disposable PostgreSQL proof; see {@link runDisposablePostgresProofEffect}. */
export function runDisposablePostgresProof(
  dependencies: DisposableProofDependencies,
  options: DisposableProofOptions
): Promise<DisposableProofReceipt> {
  return runHostEffect(runDisposablePostgresProofEffect(dependencies, options))
}

/**
 * Proves the connection to the disposable instance is encrypted, and that the
 * check would notice a plaintext connection. The server reports both.
 */
function proveServerSideTlsEffect(
  effects: ProofEffects,
  provisioned: ProvisionedDatabase
): Effect.Effect<DisposableProofReceipt['tls'], HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const configuration = yield* effects.query(provisioned.runtimeUrl, 'SHOW ssl')
    const serverSsl = firstValue(configuration, 'ssl')
    if (typeof serverSsl !== 'string') {
      return yield* Effect.fail(
        new Error('the disposable instance did not report its server TLS setting')
      )
    }
    if (serverSsl !== 'on') {
      return yield* Effect.fail(
        new Error('the disposable instance does not have server-side TLS enabled')
      )
    }

    const encrypted = yield* effects.query(
      provisioned.runtimeUrl,
      'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()'
    )
    if (!isTrue(firstValue(encrypted, 'ssl'))) {
      return yield* Effect.fail(new Error('the disposable instance connection was not encrypted'))
    }

    const plaintext = yield* effects.query(
      plaintextUrl(provisioned.runtimeUrl),
      'SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()'
    )
    if (!isFalse(firstValue(plaintext, 'ssl'))) {
      return yield* Effect.fail(
        new Error('the disposable instance encryption check cannot tell a plaintext session')
      )
    }

    return { serverSsl, sessionEncrypted: true, plaintextSessionEncrypted: false }
  })
}

/**
 * Proves the canonical role boundary: the migration role owns the schemas, and
 * the runtime role may not create objects in them.
 */
function proveRoleBoundaryEffect(
  effects: ProofEffects,
  provisioned: ProvisionedDatabase,
  options: DisposableProofOptions
): Effect.Effect<void, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const ownership = yield* effects.query(
      provisioned.migrationUrl,
      `SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = '${PROOF_APP_SCHEMA}'`
    )
    if (ownerOf(ownership, PROOF_APP_SCHEMA) !== provisioned.migrationRole) {
      return yield* Effect.fail(
        new Error('the application schema is not owned by the canonical migration role')
      )
    }

    const privilege = yield* effects.query(
      provisioned.runtimeUrl,
      `SELECT has_schema_privilege(current_user, '${PROOF_APP_SCHEMA}', 'CREATE') AS ddl`
    )
    if (!isFalse(firstValue(privilege, 'ddl'))) {
      return yield* Effect.fail(
        new Error('the runtime role may create objects in the application schema')
      )
    }
    yield* expectRefusedEffect(
      effects,
      provisioned.runtimeUrl,
      `CREATE TABLE ${PROOF_APP_SCHEMA}.runtime_ddl_probe (id integer)`,
      'the runtime role created an object in the application schema'
    )

    const authOwnership = yield* effects.query(
      provisioned.migrationUrl,
      `SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace WHERE nspname = '${options.authSchema}'`
    )
    if (ownerOf(authOwnership, options.authSchema) !== provisioned.migrationRole) {
      return yield* Effect.fail(
        new Error('the auth schema is not owned by the canonical migration role')
      )
    }
    const authPrivilege = yield* effects.query(
      provisioned.runtimeUrl,
      `SELECT has_schema_privilege(current_user, '${options.authSchema}', 'CREATE') AS ddl`
    )
    if (!isFalse(firstValue(authPrivilege, 'ddl'))) {
      return yield* Effect.fail(new Error('the runtime role may create objects in the auth schema'))
    }
  })
}

/** Runs a statement that must be refused, and fails when it is not. */
function expectRefusedEffect(
  effects: ProofEffects,
  url: string,
  statement: string,
  message: string
): Effect.Effect<void, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const refused = yield* effects.query(url, statement).pipe(
      Effect.as(false),
      Effect.orElseSucceed(() => true)
    )
    if (!refused) return yield* Effect.fail(new Error(message))
  })
}

/**
 * Runs the ordered migration checks. Their order is the hosted lane's order and
 * is part of the contract.
 */
function runOrderedMigrationChecksEffect(
  effects: ProofEffects,
  environment: Record<string, string | undefined>,
  secrets: readonly string[] = []
): Effect.Effect<ProofCommandRecord[], HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const records: ProofCommandRecord[] = []
    for (const step of PROOF_MIGRATION_STEPS) {
      if (step.kind === 'assert-url-present') {
        if (!environment[step.name]) {
          return yield* Effect.fail(
            new Error(`${step.name} must be set before the migration checks continue`)
          )
        }
        continue
      }
      const result = yield* effects.command(step.command, step.args, environment)
      if (result.status !== 0) {
        // The failing lines are carried so the failure says what went wrong. The
        // secrets are redacted inside the evidence, before it is truncated, so a
        // secret that crosses the truncation boundary cannot leave a fragment
        // behind that the caller's own redaction would not match.
        const detail = failureEvidence(`${result.stdout}\n${result.stderr}`, secrets)
        return yield* Effect.fail(
          new Error(
            `${step.command} ${step.args.join(' ')} failed with exit code ${result.status}${detail ? `: ${detail}` : ''}`
          )
        )
      }
      records.push({ command: step.command, args: step.args })
    }
    return records
  })
}

/**
 * Proves the runtime role may write through the application tables the
 * migration role created.
 */
function proveRuntimeDmlEffect(
  effects: ProofEffects,
  provisioned: ProvisionedDatabase
): Effect.Effect<void, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const hex = randomBytes(16).toString('hex')
    const uuid = [
      hex.slice(0, 8),
      hex.slice(8, 12),
      hex.slice(12, 16),
      hex.slice(16, 20),
      hex.slice(20, 32),
    ].join('-')
    yield* effects.query(
      provisioned.runtimeUrl,
      `INSERT INTO ${PROOF_APP_SCHEMA}.users (id) VALUES ($1::uuid)`,
      [uuid]
    )
    const rows = yield* effects.query(
      provisioned.runtimeUrl,
      `SELECT count(*)::int AS count FROM ${PROOF_APP_SCHEMA}.users WHERE id = $1::uuid`,
      [uuid]
    )
    if (Number(firstValue(rows, 'count')) !== 1) {
      return yield* Effect.fail(new Error('the runtime role did not read back the row it wrote'))
    }
    yield* effects.query(
      provisioned.runtimeUrl,
      `DELETE FROM ${PROOF_APP_SCHEMA}.users WHERE id = $1::uuid`,
      [uuid]
    )
  })
}

/** The backup and restore test, run against the lane's own disposable database. */
export const BACKUP_RESTORE_TEST = 'packages/auth/tests/integration/schema-backup-restore.test.ts'

/**
 * The URL the backup and restore test connects with: the instance's own
 * superuser, on the proof database the lane created, verified against the pinned
 * certificate. The test creates and drops its own schema and restore database
 * there, and touches no other database.
 */
export function backupRestoreUrl(adminUrl: string, certificatePath: string): string {
  return certificateVerifiedDatabaseUrl(adminUrl, certificatePath)
}

/**
 * The URL of the owned proof database, verified with the instance's own
 * certificate.
 *
 * Every proof that runs against the instance uses this URL, so every one of
 * them runs against the same instance over the same verified connection.
 */
function certificateVerifiedDatabaseUrl(adminUrl: string, certificatePath: string): string {
  const url = new URL(adminUrl)
  url.pathname = `/${PROOF_DATABASE}`
  url.search = ''
  url.searchParams.set('sslmode', 'verify-full')
  url.searchParams.set('sslrootcert', certificatePath)
  return url.toString()
}

/** The minimal environment for the backup and restore test: its one URL, nothing else that routes. */
export function backupRestoreEnvironment(
  testUrl: string,
  inherited: Record<string, string | undefined> = process.env
): Record<string, string | undefined> {
  const environment: Record<string, string | undefined> = {}
  for (const name of ['PATH', 'TMPDIR', 'LANG']) {
    if (inherited[name]) environment[name] = inherited[name]
  }
  environment.AUTH_POSTGRES_TEST_URL = testUrl
  return environment
}

/**
 * The failure evidence of a command that did not pass.
 *
 * The first lines of a test run are its header and its passing tests, so
 * keeping them hides the failure. The failing lines are kept instead.
 *
 * Every secret is redacted **before** the evidence is truncated. A truncation
 * that cuts a secret leaves a fragment of it, and a fragment is not the secret
 * the caller's own redaction looks for, so the order matters.
 */
export function failureEvidence(output: string, secrets: readonly string[] = []): string {
  const lines = String(output ?? '')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const failing = lines.filter((line) =>
    /\(fail\)|\(todo\)|error:|assertionerror|expected|received|exception/i.test(line)
  )
  const chosen = (failing.length > 0 ? failing : lines.slice(-5)).slice(0, 20)
  return redactSecrets(chosen.join('\n'), secrets).slice(0, 2000)
}

/**
 * Proves the self-hosted auth lifecycle against the same owned instance.
 *
 * The lifecycle signs a user up, reads the session back, revokes it and proves
 * the persisted session is gone. The suite skips itself when its variable is
 * absent, so the qualification that runs it refuses a run that skipped or that
 * reported no passing case: a skipped run is not a proof.
 *
 * The instance is the one this proof owns, and the connection is verified with
 * that instance's own certificate, so the lifecycle is proved against the same
 * certificate-verified disposable instance as everything else in this proof.
 */
function proveAuthLifecycleEffect(
  effects: ProofEffects,
  input: { readonly adminUrl: string; readonly certificatePath: string }
): Effect.Effect<void, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const databaseUrl = certificateVerifiedDatabaseUrl(input.adminUrl, input.certificatePath)
    yield* hostSync(() => {
      assertLoopbackTlsUrl(databaseUrl, 'AUTH_POSTGRES_TEST_URL', 'verify-full')
      proveSelfHostedAuthLifecycle(
        (name, args, environment) => effects.raw.command(name, args, environment),
        { databaseUrl },
        { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LANG: process.env.LANG }
      )
    })
  })
}

/**
 * Runs the backup and restore test on the disposable instance. A failed run fails
 * the proof, and so does a run that passed nothing: a skipped test is not a proof.
 */
function proveBackupRestoreEffect(
  effects: ProofEffects,
  input: { readonly adminUrl: string; readonly certificatePath: string },
  secrets: readonly string[] = []
): Effect.Effect<void, HostOperationFailure | Error> {
  return Effect.gen(function* () {
    const testUrl = backupRestoreUrl(input.adminUrl, input.certificatePath)
    yield* hostSync(() => assertLoopbackTlsUrl(testUrl, 'AUTH_POSTGRES_TEST_URL', 'verify-full'))
    const result = yield* effects.command(
      'bun',
      ['--no-env-file', 'test', BACKUP_RESTORE_TEST],
      backupRestoreEnvironment(testUrl)
    )
    const output = `${result.stdout}\n${result.stderr}`
    if (result.status !== 0) {
      const detail = failureEvidence(output, secrets)
      return yield* Effect.fail(
        new Error(
          `the backup and restore test failed with exit code ${result.status}${detail ? `: ${detail}` : ''}`
        )
      )
    }
    if (!/\b[1-9]\d* pass\b/.test(output) || /\b[1-9]\d* skip\b/.test(output)) {
      return yield* Effect.fail(
        new Error(
          'the backup and restore test did not run to completion; a skipped run is not a proof'
        )
      )
    }
  })
}

/**
 * Runs the merged auth schema initializer: it must apply the provider tables
 * once, and a replay must change nothing.
 */
function proveAuthSchemaInitializationEffect(
  effects: ProofEffects,
  provisioned: ProvisionedDatabase,
  options: DisposableProofOptions,
  connection: { readonly authMigrationUrl: string }
): Effect.Effect<
  { applied: boolean; created: readonly string[]; replayApplied: boolean },
  HostOperationFailure | Error
> {
  return Effect.gen(function* () {
    yield* hostSync(() =>
      assertLoopbackTlsUrl(
        connection.authMigrationUrl,
        'AUTH_MIGRATION_DATABASE_URL',
        'verify-full'
      )
    )
    const environment: Record<string, string | undefined> = {
      AUTH_MIGRATION_DATABASE_URL: connection.authMigrationUrl,
      AUTH_BASE_URL: options.authBaseUrl,
      AUTH_SECRET: options.authSecret,
      AUTH_TRUSTED_ORIGINS: options.authTrustedOrigin,
      AUTH_SECURE_COOKIES: 'true',
      AUTH_EMAIL_VERIFICATION_REQUIRED: 'true',
    }

    const applied = yield* effects.applyAuthSchema(environment)
    if (applied.applied !== true) {
      return yield* Effect.fail(
        new Error('the auth schema initializer did not apply the provider tables')
      )
    }
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target; a fresh copy
    const created = [...applied.before.create].sort()
    // oxlint-disable-next-line unicorn/no-array-sort -- ES2022 library target; a fresh copy
    if (JSON.stringify(created) !== JSON.stringify([...EXPECTED_AUTH_TABLES].sort())) {
      return yield* Effect.fail(
        new Error('the auth schema initializer did not create the provider tables')
      )
    }
    if (
      !applied.after ||
      applied.after.create.length > 0 ||
      applied.after.add.length > 0 ||
      applied.after.indexes.length > 0
    ) {
      return yield* Effect.fail(
        new Error('the auth schema initializer left pending work after applying')
      )
    }

    const replay = yield* effects.applyAuthSchema(environment)
    if (replay.applied !== false) {
      return yield* Effect.fail(new Error('replaying the auth schema initializer was not a no-op'))
    }
    if (
      replay.before.create.length > 0 ||
      replay.before.add.length > 0 ||
      replay.before.indexes.length > 0
    ) {
      return yield* Effect.fail(
        new Error('replaying the auth schema initializer found pending work')
      )
    }

    yield* expectRefusedEffect(
      effects,
      provisioned.runtimeUrl,
      `CREATE TABLE ${options.authSchema}.runtime_ddl_probe (id integer)`,
      'the runtime role created an object in the auth schema'
    )

    return { applied: applied.applied, created, replayApplied: replay.applied }
  })
}
