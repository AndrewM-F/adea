// The real disposable PostgreSQL proof: the wiring that starts a loopback-only,
// digest-pinned container, provisions the canonical roles through the
// repository's canonical boundary fixture, runs the merged auth schema
// initializer, and removes the container it created.
//
// The proof logic lives in `scripts/database/disposable-postgres-ci.ts` so it can be
// exercised without a container. This module supplies the real dependencies.
//
// Nothing here reaches a hosted database, a production resource or a
// credential store. The container is published on the loopback interface only.
// The container's admin password is generated for the run; the canonical
// migration and runtime roles keep the role-name passwords the reused
// canonical boundary fixture gives them. Those are synthetic fixture
// credentials on an ephemeral loopback instance, and the receipt carries none
// of them.

import { Effect } from 'effect'
import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
} from '../tooling/host-effect.ts'

import {
  captureProvisioningImage,
  dockerDaemonAvailable,
  startFromCaptureImage,
} from '../smoke/capture-provisioning.ts'
import {
  containerRemovalCommand,
  failureEvidence,
  LOOPBACK_HOST,
  PROOF_AUTH_SCHEMA,
  runDisposablePostgresProofEffect,
  type DisposableProofDependencies,
  type DisposableProofOptions,
  type ProofQueryResult,
} from './disposable-postgres-ci'
import {
  canonicalUrl,
  createCanonicalDatabase,
  ensureCanonicalRoles,
} from '../../packages/db/tests/fixtures/canonical-boundary'
import { applyAuthSchema } from '../../packages/auth/src/schema-init'
import { classifyDisposableProofEvidence } from './fresh-postgres-acceptance/evidence.ts'
import { assertDatabaseProof } from './fresh-postgres-acceptance/recovery.ts'
import { readCheckoutProvenanceEffect } from './fresh-postgres-acceptance/provenance.ts'
import { dbProofServiceEffect } from './db-proof-service.ts'

const dbRequire = createRequire(new URL('../../packages/db/package.json', import.meta.url))
import type {
  PostgresFactory,
  PostgresQueryParameters,
} from '../../packages/db/src/proof-driver-types.ts'
const loadedPostgres = dbRequire('postgres') as PostgresFactory | { default: PostgresFactory }
const postgres: PostgresFactory =
  typeof loadedPostgres === 'function' ? loadedPostgres : loadedPostgres.default

/** The repository root, the working directory of every proof command. */
const repositoryRoot = fileURLToPath(new URL('../..', import.meta.url))

/** The base URL the auth initializer validates. It is never contacted. */
const AUTH_BASE_URL = 'https://adea-ci.example.test'

/** The secret the auth initializer validates. It is generated for the run. */
const AUTH_SECRET = 'adea-ci-disposable-auth-secret-0123456789abcdef'

/** The origin the auth initializer validates. */
const AUTH_TRUSTED_ORIGIN = AUTH_BASE_URL

/** Runs one Docker command and reports its status. */
function docker(
  args: readonly string[],
  what: string
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync('docker', [...args], {
    encoding: 'utf8',
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  })
  if (result.error) {
    throw new Error(`${what} failed: ${result.error.message}`)
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

/**
 * Creates the owned container from the digest-pinned image, retrying a
 * rate-limited pull from the same digest on the fallback registries the
 * repository already uses. A digest names the content, so a fallback cannot
 * change what runs.
 */
function createContainer(input: {
  name: string
  password: string
  image: string
  startScript: string
}): void {
  const prefix = [
    'create',
    '--name',
    input.name,
    '-p',
    `${LOOPBACK_HOST}::5432`,
    '-e',
    `POSTGRES_PASSWORD=${input.password}`,
    '--entrypoint',
    'sh',
  ]
  const result = startFromCaptureImage((image, remainingMs) => {
    const started = spawnSync('docker', [...prefix, image, '-c', input.startScript], {
      encoding: 'utf8',
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: Math.max(1, remainingMs),
    })
    return {
      status: started.status ?? 1,
      stdout: started.stdout ?? '',
      stderr: started.stderr ?? '',
    }
  })
  if (result.error) {
    throw new Error(`creating the disposable PostgreSQL instance failed: ${result.error.message}`)
  }
  if (result.status !== 0) {
    // Keep the daemon's own reason (for example a registry quota) in the error; the password is
    // redacted before the text is truncated.
    const reason = failureEvidence(result.stderr, [input.password])
    throw new Error(
      reason
        ? `creating the disposable PostgreSQL instance failed: ${reason}`
        : 'creating the disposable PostgreSQL instance failed'
    )
  }
}

/** True when the host can generate the disposable server's TLS material. */
function opensslAvailable(): boolean {
  const result = spawnSync('openssl', ['version'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10_000,
  })
  return !result.error && result.status === 0
}

/**
 * Writes a one-day self-signed certificate for the loopback interface. The
 * disposable instance is bound to loopback and is removed with the run, so the
 * certificate never leaves the machine.
 */
function createCertificate(directory: string): void {
  const result = spawnSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      `${directory}/server.key`,
      '-out',
      `${directory}/server.crt`,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
      '-addext',
      'keyUsage=critical,digitalSignature,keyEncipherment,keyCertSign',
    ],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 60_000,
    }
  )
  if (result.error || result.status !== 0) {
    throw new Error('generating the disposable instance TLS material failed')
  }
}

/** A client of the application driver. */
type PostgresClient = ReturnType<PostgresFactory>

/** One client, ended however the work that uses it ends. */
const withPostgres = <A, E>(
  url: string,
  end: (sql: PostgresClient) => Promise<void>,
  use: (sql: PostgresClient) => Effect.Effect<A, E>
) =>
  Effect.acquireUseRelease(
    hostSync(() => postgres(url, { max: 1, onnotice: () => {} })),
    use,
    (sql) => hostNative(() => end(sql))
  )

const provisionEffect = (input: {
  adminUrl: string
  authSchema: string
  database: string
  migrationRole: string
  runtimeRole: string
}) =>
  Effect.gen(function* () {
    yield* withPostgres(
      input.adminUrl,
      (admin) => admin.end(),
      (admin) =>
        Effect.gen(function* () {
          yield* hostNative(() => ensureCanonicalRoles(admin))
          yield* hostNative(() =>
            createCanonicalDatabase(
              admin,
              (database) => {
                const url = new URL(input.adminUrl)
                url.pathname = `/${database}`
                return url.toString()
              },
              input.database
            )
          )
        })
    )

    // The auth schema belongs to the owned database, next to the application
    // schema the canonical fixture created, because that is where the merged auth
    // schema initializer creates the provider tables.
    const ownedUrl = new URL(input.adminUrl)
    ownedUrl.pathname = `/${input.database}`
    yield* withPostgres(
      ownedUrl.toString(),
      (owned) => owned.end(),
      (owned) =>
        Effect.gen(function* () {
          yield* hostNative(() =>
            owned.unsafe(
              `create schema if not exists ${input.authSchema} authorization ${input.migrationRole}`
            )
          )
          yield* hostNative(() =>
            owned.unsafe(`grant usage on schema ${input.authSchema} to ${input.runtimeRole}`)
          )
        })
    )

    const migrationUrl = canonicalUrl(input.adminUrl, input.database, input.migrationRole)
    const runtimeUrl = canonicalUrl(input.adminUrl, input.database, input.runtimeRole)
    return {
      migrationRole: input.migrationRole,
      migrationUrl,
      runtimeRole: input.runtimeRole,
      runtimeUrl,
      unpooledUrl: runtimeUrl,
    }
  })

/**
 * Creates the canonical roles and the owned database with the repository's
 * canonical boundary fixture, so the proof uses the same role attributes,
 * schema ownership and default privileges as every other lane. The auth
 * schema is created here too, owned by the migration role, because the merged
 * auth schema initializer only ever creates tables inside an existing schema.
 */
function provision(input: {
  adminUrl: string
  authSchema: string
  database: string
  migrationRole: string
  runtimeRole: string
}): Promise<{
  migrationRole: string
  migrationUrl: string
  runtimeRole: string
  runtimeUrl: string
  unpooledUrl: string
}> {
  return runHostEffect(provisionEffect(input))
}

const queryEffect = (url: string, statement: string, parameters?: readonly unknown[]) =>
  withPostgres(
    url,
    (sql) => sql.end({ timeout: 5 }),
    (sql) =>
      // The seam carries its values untyped, because a proof command names them as plain values;
      // the driver takes the serializable ones.
      hostNative(() => sql.unsafe(statement, parameters as PostgresQueryParameters))
  ).pipe(Effect.map((rows) => rows as unknown as ProofQueryResult))

/**
 * Runs one statement against the disposable instance. The application driver is
 * used, so the proof exercises the same transport the application uses: it
 * encrypts the connection and, like the hosted lane, does not verify the
 * disposable server's certificate.
 */
function query(
  url: string,
  statement: string,
  parameters?: readonly unknown[]
): Promise<ProofQueryResult> {
  return runHostEffect(queryEffect(url, statement, parameters))
}

/** Runs one command of the ordered migration checks. */
function command(
  name: string,
  args: readonly string[],
  environment: Record<string, string | undefined>
): { status: number; stdout: string; stderr: string } {
  const result = spawnSync(name, [...args], {
    cwd: repositoryRoot,
    encoding: 'utf8',
    env: environment as NodeJS.ProcessEnv,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 630_000,
  })
  if (result.error) {
    throw new Error(`${name} could not be started`)
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

/**
 * Removes the owned container and nothing else, within a bounded time, and
 * takes the anonymous volumes Docker created for that container with it. A
 * container Docker reports as absent is already removed, so a run that failed
 * before the container existed still tears down cleanly.
 */
function removeContainer(name: string): void {
  const result = spawnSync('docker', containerRemovalCommand(name), {
    encoding: 'utf8',
    // SIGKILL, because a removal that outlives its bound must not hold the
    // teardown, and therefore the termination, open.
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  })
  if (result.error) {
    throw new Error('removing the disposable PostgreSQL instance failed')
  }
  if (result.status !== 0 && !/no such container/i.test(result.stderr ?? '')) {
    throw new Error('removing the disposable PostgreSQL instance failed')
  }
}

const dependencies: DisposableProofDependencies = {
  dockerAvailable: dockerDaemonAvailable,
  opensslAvailable,
  createContainer,
  docker,
  createCertificate,
  provision,
  applyAuthSchema: (environment) => applyAuthSchema(environment),
  command,
  query,
  removeContainer,
  now: () => Date.now(),
  sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
}

/**
 * The proof as the job runs it: it prints the receipt, or the reason it failed and exit code 1.
 * The service description and the checkout provenance are read first; a malformed service
 * description ends the command before the proof starts.
 */
export const mainEffect = (env: Record<string, string | undefined> = process.env) =>
  Effect.gen(function* () {
    /** The provenance of the checkout the proof runs in. */
    const provenance = yield* readCheckoutProvenanceEffect(repositoryRoot)
    // In GitLab CI the job's own TLS PostgreSQL service replaces the container (no Docker socket).
    const service = yield* dbProofServiceEffect(env)

    const options: DisposableProofOptions = {
      image: captureProvisioningImage,
      authSchema: PROOF_AUTH_SCHEMA,
      authBaseUrl: AUTH_BASE_URL,
      authSecret: AUTH_SECRET,
      authTrustedOrigin: AUTH_TRUSTED_ORIGIN,
      // The receipt names the commit, the cleanliness and the source of the
      // checkout that produced it, so the artifact it proves is reproducible. The
      // proof runs the code of that same checkout, so the tree the code came from
      // is the same tree.
      checkout: provenance,
      module: provenance,
      // This run provisions a real disposable instance and proves against a real
      // database, so it is real evidence: `ci` in CI and `local-disposable`
      // everywhere else. It is never `simulated`.
      evidence: classifyDisposableProofEvidence(env),
      ...(service
        ? { service: { adminUrl: service.tlsAdminUrl, certificatePath: service.certificatePath } }
        : {}),
    }

    yield* Effect.gen(function* () {
      const receipt = yield* runDisposablePostgresProofEffect(dependencies, options)
      // The proof publishes a receipt the recovery procedure can consume. A
      // receipt it cannot consume is not a receipt, and the proof fails rather
      // than publishing one.
      yield* hostSync(() => assertDatabaseProof(receipt))
      console.log(`DISPOSABLE_POSTGRES_PROOF ${JSON.stringify(receipt)}`)
    }).pipe(
      Effect.catch((failure) =>
        Effect.sync(() => {
          const error = failure instanceof HostOperationFailure ? failure.original : failure
          console.error(
            error instanceof Error ? error.message : 'the disposable PostgreSQL proof failed'
          )
          process.exitCode = 1
        })
      )
    )
  })

// The proof keeps its own signal handling (the owned-container teardown re-raises SIGINT and
// SIGTERM), so the program runs without the CLI signal bridge.
await runHostEffect(mainEffect())
