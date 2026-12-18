// M10 #33 packaged application-level vault evidence lane.
// Bundles the production vault adapter into a disposable probe, runs it with
// the Bun executable shipped inside an Electrobun app, and records redacted
// results. A parent cleanup attempt runs even when the probe times out.
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { Data, Effect } from 'effect'

import { HostOperationFailure, hostSync, runHostMain } from '../tooling/host-effect.ts'

const repoRoot = resolve(import.meta.dir, '../..')
const defaultBundle = join(repoRoot, 'apps/desktop/shell/build/stable-macos-arm64/Adea.app')
const defaultArtifact = join(repoRoot, 'artifacts/packaged/m10-33-vault-evidence.json')
const PROBE_TIMEOUT_MS = 60_000
const CLEANUP_TIMEOUT_MS = 10_000

/** What the probe wrote into one refused store, as the assertions read it. */
interface StoreRefusal {
  code?: unknown
  writes?: unknown
}

/** The evidence the assertions run over: the journey flags and the refused stores. */
type EvidenceLike = {
  journey?: Record<string, unknown>
  refused?: Record<string, StoreRefusal | undefined>
}

/** What the cleanup established on each path. */
type CleanupEvidence = {
  attempted?: boolean
  succeeded?: unknown
  securityCliSucceeded?: unknown
  bundledRuntimeSucceeded?: unknown
}

/** The run's Bun executable, the app root it came from, and where an extracted payload lives. */
export interface ResolvedRuntime {
  readonly runtimePath: string
  readonly appRoot: string
  readonly archivePath?: string
  readonly extractDir?: string
}

/** The evidence artifact this lane writes. */
export interface VaultEvidenceArtifact {
  schemaVersion: number
  lane: string
  status: 'failed' | 'passed'
  sourceCommit: string
  bundle: {
    kind: 'stable-payload' | 'direct-bundle'
    app: string
    archiveSha256: string | null
    runtimeSha256: string
  }
  probe: Record<string, unknown>
  cleanup: CleanupEvidence
}

/** The arguments of one invocation. */
export interface VaultLaneArguments {
  readonly appBundle: string
  readonly artifact: string
  readonly sourceCommit: string
  readonly selfTest: boolean
}

/** Deletes every keychain slot the probe may have created; false when one could not be deleted. */
const cleanupSecuritySlots = (base: string) =>
  Effect.gen(function* () {
    let succeeded = true
    for (const suffix of ['journey', 'journey.bun', 'denied', 'locked', 'mismatch']) {
      const service = `${base}.${suffix}`
      const result = yield* hostSync(() =>
        spawnSync(
          '/usr/bin/security',
          ['delete-generic-password', '-s', service, '-a', 'master-key-v1'],
          { stdio: 'ignore', timeout: CLEANUP_TIMEOUT_MS }
        )
      )
      if (result.error || (result.status !== 0 && result.status !== 44)) succeeded = false
    }
    return succeeded
  })

const cleanupProbe = String.raw`
const base = process.env.ADEA_M10_VAULT_SERVICE_ID
if (!base) throw new Error('missing cleanup service id')
const names = ['journey', 'denied', 'locked', 'mismatch']
for (const suffix of names) {
  const service = base + '.' + suffix
  for (const candidate of [service, service + '.bun']) {
    try { await Bun.secrets?.delete?.({ service: candidate, name: 'master-key-v1' }) } catch {}
    try {
      const result = Bun.spawnSync([
        '/usr/bin/security', 'delete-generic-password', '-s', candidate,
        '-a', 'master-key-v1',
      ], { stdout: 'ignore', stderr: 'ignore' })
      if (result.exitCode !== 0 && result.exitCode !== 44) throw new Error('security cleanup failed')
    } catch {}
  }
}
`

/** An argument the lane does not take; the lane prints its usage and exits 2. */
class UsageError extends Data.TaggedError('UsageError')<{}> {}

const USAGE =
  'usage: bun scripts/dev-runtime/test-m10-33-packaged-vault.ts [--app-bundle <Adea.app>] [--artifact <path>] [--source-commit <sha>] [--self-test]'

const parseArgs = (argv: readonly string[]) =>
  Effect.gen(function* () {
    let appBundle = defaultBundle
    let artifact = defaultArtifact
    let sourceCommit: string | undefined
    let selfTest = false
    for (let index = 0; index < argv.length; index += 1) {
      const flag = argv[index]
      const value = argv[index + 1]
      if (flag === '--app-bundle' && value) {
        appBundle = resolve(value)
        index += 1
      } else if (flag === '--artifact' && value) {
        artifact = resolve(value)
        index += 1
      } else if (flag === '--source-commit' && value) {
        sourceCommit = value
        index += 1
      } else if (flag === '--self-test') {
        selfTest = true
      } else {
        return yield* Effect.fail(new UsageError())
      }
    }
    return {
      appBundle,
      artifact,
      sourceCommit:
        sourceCommit ?? (yield* runEffect('git', ['rev-parse', 'HEAD'], 5_000)).stdout.trim(),
      selfTest,
    } satisfies VaultLaneArguments
  })

function run(
  command: string,
  args: string[],
  timeout: number,
  input?: string,
  environment?: Record<string, string>
) {
  const result = spawnSync(command, args, {
    cwd: repoRoot,
    encoding: 'utf8',
    input,
    maxBuffer: 2 * 1024 * 1024,
    timeout,
    ...(environment ? { env: { ...process.env, ...environment } } : {}),
  })
  if (result.error) throw new Error(`command failed: ${result.error.name}`)
  if (result.status !== 0) throw new Error(`command exited ${result.status ?? 'unknown'}`)
  return result
}

const runEffect = (...args: Parameters<typeof run>) => hostSync(() => run(...args))

const sha256 = (file: string) =>
  hostSync(() => {
    const hash = createHash('sha256')
    hash.update(readFileSync(file))
    return hash.digest('hex')
  })

/** A disposable directory, removed when the scope that made it closes. */
const scratchDirectory = (prefix: string) =>
  Effect.acquireRelease(
    hostSync(() => mkdtempSync(join(tmpdir(), prefix))),
    (directory) => Effect.sync(() => rmSync(directory, { recursive: true, force: true }))
  )

/**
 * The app's Bun executable. A stable payload is extracted into a directory the surrounding scope
 * removes, so it outlives the probe and the cleanup that run with it.
 */
const resolveRuntime = (appBundle: string) =>
  Effect.gen(function* () {
    const directRuntime = join(appBundle, 'Contents/MacOS/bun')
    if (yield* hostSync(() => existsSync(directRuntime)))
      return { runtimePath: directRuntime, appRoot: appBundle } satisfies ResolvedRuntime
    const resources = join(appBundle, 'Contents/Resources')
    const archives = yield* hostSync(() =>
      existsSync(resources)
        ? readdirSync(resources)
            .filter((name) => name.endsWith('.tar.zst'))
            .map((name) => join(resources, name))
        : []
    )
    if (archives.length !== 1)
      return yield* Effect.fail(new Error('app bundle has no unique payload archive'))
    const extractDir = yield* scratchDirectory('adea-m10-33-vault-payload-')
    yield* runEffect('tar', ['--zstd', '-xf', archives[0], '-C', extractDir], 120_000)
    const extractedApp = join(extractDir, 'Adea.app')
    const runtimePath = join(extractedApp, 'Contents/MacOS/bun')
    if (!(yield* hostSync(() => existsSync(runtimePath))))
      return yield* Effect.fail(new Error('payload has no Bun executable'))
    return {
      runtimePath,
      appRoot: extractedApp,
      archivePath: archives[0],
      extractDir,
    } satisfies ResolvedRuntime
  })

function relativeArtifactPath(file: string): string {
  const value = relative(repoRoot, file)
  return value && !value.startsWith('../') ? value : '<external-bundle>'
}

function assertEvidence(value: EvidenceLike): void {
  const failures: string[] = []
  const journey = value?.journey
  if (journey?.bunSecretsSupported !== true) failures.push('Bun.secrets unsupported')
  if (journey?.legacyKeyRetained !== true) failures.push('legacy key was not retained')
  if (journey?.migratedKeyMatches !== true) failures.push('migration key mismatch')
  if (journey?.upgradedVaultOpened !== true) failures.push('upgraded vault did not open')
  if (journey?.downgradedVaultOpened !== true) failures.push('downgraded vault did not open')
  for (const reason of ['denied', 'locked']) {
    if (value?.refused?.[reason]?.code !== 'auth_required') {
      failures.push(`${reason} store was not refused`)
    }
    if (value?.refused?.[reason]?.writes !== 0) failures.push(`${reason} attempted a write`)
  }
  if (value?.refused?.mismatch?.code !== 'corrupt_state') {
    failures.push('mismatched stores were not refused')
  }
  if (failures.length) throw new Error('packaged vault assertions failed')
}

function assertCleanupSucceeded(value: CleanupEvidence): void {
  if (
    value?.securityCliSucceeded !== true ||
    value?.bundledRuntimeSucceeded !== true ||
    value?.succeeded !== true
  ) {
    throw new Error('packaged vault cleanup failed')
  }
}

function appendFailure(existing: Error | undefined, next: Error): Error {
  if (!existing) return next
  return new Error(`${existing.message}; ${next.message}`)
}

function runSelfTest(): void {
  const passing: Required<EvidenceLike> = {
    journey: {
      bunSecretsSupported: true,
      legacyKeyRetained: true,
      migratedKeyMatches: true,
      upgradedVaultOpened: true,
      downgradedVaultOpened: true,
    },
    refused: {
      denied: { code: 'auth_required', writes: 0 },
      locked: { code: 'auth_required', writes: 0 },
      mismatch: { code: 'corrupt_state' },
    },
  }
  assertEvidence(passing)
  for (const [section, field, value] of [
    ['journey', 'legacyKeyRetained', false],
    ['journey', 'upgradedVaultOpened', false],
    ['refused', 'denied', { code: 'accepted', writes: 1 }],
    ['refused', 'mismatch', { code: 'accepted' }],
  ] as Array<[section: 'journey' | 'refused', field: string, value: unknown]>) {
    const failed: Required<EvidenceLike> = structuredClone(passing)
    if (section === 'journey') failed.journey[field] = value
    else failed.refused[field] = value as StoreRefusal
    try {
      assertEvidence(failed)
    } catch {
      continue
    }
    throw new Error('packaged vault assertion self-test failed')
  }
  assertCleanupSucceeded({
    securityCliSucceeded: true,
    bundledRuntimeSucceeded: true,
    succeeded: true,
  })
  try {
    assertCleanupSucceeded({
      securityCliSucceeded: true,
      bundledRuntimeSucceeded: false,
      succeeded: false,
    })
  } catch {
    // A cleanup failure must stay a process failure even when the probe had
    // no other error.
    console.log('M10-33 PACKAGED VAULT CLEANUP FAILURE SELF-TEST PASS')
    console.log('M10-33 PACKAGED VAULT SELF-TEST PASS')
    return
  }
  throw new Error('packaged vault cleanup assertion self-test failed')
}

/** The original failure a host operation carried, or the failure itself. */
function original(failure: unknown): unknown {
  return failure instanceof HostOperationFailure ? failure.original : failure
}

const mainEffect = (argv: readonly string[]) =>
  Effect.gen(function* () {
    const { appBundle, artifact, sourceCommit, selfTest } = yield* parseArgs(argv)
    if (selfTest) {
      yield* hostSync(runSelfTest)
      return
    }
    if (process.platform !== 'darwin')
      return yield* Effect.fail(new Error('packaged vault evidence requires macOS'))
    if (!/^[0-9a-f]{7,40}$/.test(sourceCommit))
      return yield* Effect.fail(new Error('invalid source commit'))
    if (!(yield* hostSync(() => existsSync(appBundle))))
      return yield* Effect.fail(new Error('app bundle does not exist'))

    // The scope removes the extracted payload, then the probe directory, after the cleanup below.
    const outcome = yield* Effect.scoped(
      Effect.gen(function* () {
        const probeDir = yield* scratchDirectory('adea-m10-33-vault-probe-')
        let resolved: ResolvedRuntime | undefined
        let serviceId: string | undefined
        let artifactValue: VaultEvidenceArtifact | undefined
        let primaryError: Error | undefined

        const probe = Effect.gen(function* () {
          const probePath = join(probeDir, 'packaged-vault-smoke.js')
          yield* runEffect(
            'bun',
            [
              'build',
              'apps/desktop/shell/scripts/packaged-vault-smoke.ts',
              '--outfile',
              probePath,
              '--target=bun',
              '--minify',
            ],
            60_000
          )
          const runtime = yield* resolveRuntime(appBundle)
          resolved = runtime
          const service = `com.adea.m10.vault.${randomUUID()}`
          serviceId = service
          const evidence: VaultEvidenceArtifact = {
            schemaVersion: 1,
            lane: 'm10-33-packaged-vault-evidence',
            status: 'failed',
            sourceCommit,
            bundle: {
              kind: runtime.archivePath ? 'stable-payload' : 'direct-bundle',
              app: relativeArtifactPath(runtime.appRoot),
              archiveSha256: runtime.archivePath ? yield* sha256(runtime.archivePath) : null,
              runtimeSha256: yield* sha256(runtime.runtimePath),
            },
            probe: { probeSha256: yield* sha256(probePath) },
            cleanup: { attempted: false, succeeded: false },
          }
          artifactValue = evidence
          const result = yield* runEffect(
            runtime.runtimePath,
            [probePath],
            PROBE_TIMEOUT_MS,
            undefined,
            {
              ADEA_M10_VAULT_SERVICE_ID: service,
            }
          )
          const reported = yield* hostSync(
            () => JSON.parse(result.stdout) as EvidenceLike & Record<string, unknown>
          )
          evidence.probe = { ...reported, probeSha256: yield* sha256(probePath) }
          yield* hostSync(() => assertEvidence(reported))
          evidence.status = 'passed'
        }).pipe(
          Effect.catch((failure) =>
            Effect.sync(() => {
              const error = original(failure)
              primaryError =
                error instanceof Error ? error : new Error('packaged vault probe failed')
            })
          )
        )

        // The keychain slots are deleted and the evidence written even when the probe failed or the
        // lane is interrupted.
        const cleanup = Effect.gen(function* () {
          if (serviceId && resolved?.runtimePath) {
            const securityCleanup = yield* cleanupSecuritySlots(serviceId).pipe(
              Effect.orElseSucceed(() => false)
            )
            const runtimePath = resolved.runtimePath
            const service = serviceId
            const bundledCleanup = yield* runEffect(
              runtimePath,
              ['-'],
              CLEANUP_TIMEOUT_MS,
              cleanupProbe,
              {
                ADEA_M10_VAULT_SERVICE_ID: service,
              }
            ).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false)
            )
            if (artifactValue) {
              artifactValue.cleanup = {
                attempted: true,
                securityCliSucceeded: securityCleanup,
                bundledRuntimeSucceeded: bundledCleanup,
                succeeded: securityCleanup && bundledCleanup,
              }
              if (!artifactValue.cleanup.succeeded) artifactValue.status = 'failed'
              const cleanupEvidence = artifactValue.cleanup
              yield* hostSync(() => assertCleanupSucceeded(cleanupEvidence)).pipe(
                Effect.catch((failure) =>
                  Effect.sync(() => {
                    primaryError = appendFailure(primaryError, original(failure) as Error)
                  })
                )
              )
            }
          }
          if (artifactValue) {
            const evidence = artifactValue
            yield* hostSync(() => {
              mkdirSync(dirname(artifact), { recursive: true })
              writeFileSync(artifact, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 })
            }).pipe(
              Effect.catch(() =>
                Effect.sync(() => {
                  primaryError = appendFailure(
                    primaryError,
                    new Error('evidence artifact write failed')
                  )
                })
              )
            )
          }
        })

        yield* probe.pipe(Effect.ensuring(cleanup))
        return { artifactValue, primaryError }
      })
    )
    if (outcome.primaryError) return yield* Effect.fail(outcome.primaryError)
    console.log('M10-33 PACKAGED VAULT EVIDENCE PASS')
    console.log(JSON.stringify(outcome.artifactValue))
  }).pipe(
    Effect.catch((failure) =>
      failure instanceof UsageError
        ? Effect.sync(() => {
            console.error(USAGE)
            process.exitCode = 2
          })
        : Effect.fail(failure)
    )
  )

if (import.meta.main) {
  await runHostMain(mainEffect(process.argv.slice(2))).catch((error: unknown) => {
    console.error(
      `M10-33 PACKAGED VAULT EVIDENCE FAIL: ${error instanceof Error ? error.message : 'unknown error'}`
    )
    process.exitCode = 1
  })
}
