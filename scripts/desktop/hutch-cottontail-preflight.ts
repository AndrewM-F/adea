import { createRequire } from 'node:module'
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Effect } from 'effect'
import { captureCommand, type CommandResult } from '../ci/docker-pull-backoff.ts'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
} from '../tooling/host-effect.ts'

/** The environment a preflight resolution reads, as the job hands it over. */
export type HutchEnvironment = Record<string, string | undefined>

/** How `electrobun`'s own `bin/resolve-hutch.cjs` resolves the paired Hutch executable. */
export interface HutchResolver {
  ELECTROBUN_VERSION?: unknown
  PAIRED_HUTCH_VERSION?: unknown
  environmentWithPairedDefaults(environment: HutchEnvironment): HutchEnvironment
  downloadedHutchRoot(
    environment: HutchEnvironment,
    platform: string,
    userHome: string,
    target: string
  ): string
  resolveHutchBinary(options: {
    environment: HutchEnvironment
    platform: string
    arch: string
    userHome: string
    installHutch: () => Promise<never>
  }): Promise<string>
  hutchBinaryVersion(binary: string, environment: HutchEnvironment): string | undefined
}

export const cottontailPreflightArgs: readonly string[] = Object.freeze([
  'cottontail',
  'path',
  '0.5.0',
])
export const cottontailPreflightTimeoutMs = 180_000
export const canonicalArtifactsBaseUrl = 'https://electrobun-artifacts.blackboard.sh'
export const canonicalReleasesBaseUrl =
  'https://github.com/blackboardsh/electrobun/releases/download'
const expectedElectrobunVersion = '2.0.5'
const expectedHutchVersion = '0.28.2'
const resolverMarker = 'ADEA_HUTCH_BINARY='

function nativeLinuxTarget(platform: string, arch: string): string {
  if (platform !== 'linux' || (arch !== 'x64' && arch !== 'arm64'))
    throw new Error('Cottontail preflight requires native Linux x64 or ARM64')
  return `linux-${arch}`
}

function ownedPairedBinary(environment: HutchEnvironment, target: string): string {
  return join(
    resolve(environment.HUTCH_HOME!),
    'npm',
    'electrobun',
    expectedElectrobunVersion,
    target,
    'bin',
    'hutch'
  )
}

function isWithin(parent: string, candidate: string): boolean {
  const path = relative(parent, candidate)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

/** A refusal with the message the caller reads. */
const refuse = (message: string) => Effect.fail(new HostOperationFailure(new Error(message)))

/** Fails with exactly this error value, so the Promise callers see it unchanged. */
const failWith = (error: unknown) => Effect.fail(new HostOperationFailure(error))

export interface ResolvePairedHutchOptions {
  resolver: HutchResolver
  environment: HutchEnvironment
  platform?: string
  arch?: string
  userHome?: string
}

/** The verified paired executable, the arguments it is run with, and the environment that proved it. */
export interface ResolvedPairedHutch {
  binary: string
  args: readonly string[]
  environment: HutchEnvironment
}

export const resolvePairedHutchEffect = ({
  resolver,
  environment,
  platform = process.platform,
  arch = process.arch,
  userHome = homedir(),
}: ResolvePairedHutchOptions): Effect.Effect<ResolvedPairedHutch, HostOperationFailure> =>
  Effect.gen(function* () {
    const target = yield* hostSync(() => nativeLinuxTarget(platform, arch))
    if (resolver.ELECTROBUN_VERSION !== expectedElectrobunVersion)
      return yield* refuse(`Release requires Electrobun ${expectedElectrobunVersion}`)
    if (resolver.PAIRED_HUTCH_VERSION !== expectedHutchVersion)
      return yield* refuse(`Release requires paired Hutch ${expectedHutchVersion}`)
    if (environment.DASH_ARTIFACTS_BASE_URL !== canonicalArtifactsBaseUrl)
      return yield* refuse(
        `Cottontail preflight requires the canonical artifact host ${canonicalArtifactsBaseUrl}`
      )
    if (
      environment.ELECTROBUN_RELEASES_BASE_URL &&
      environment.ELECTROBUN_RELEASES_BASE_URL !== canonicalReleasesBaseUrl
    )
      return yield* refuse(`Hutch releases must come from ${canonicalReleasesBaseUrl}`)
    if (environment.ELECTROBUN_HUTCH_BINARY)
      return yield* refuse('Cottontail preflight rejects ELECTROBUN_HUTCH_BINARY overrides')
    if (!environment.HUTCH_HOME || !isAbsolute(environment.HUTCH_HOME))
      return yield* refuse('Cottontail preflight requires a run-owned absolute HUTCH_HOME')

    const pairedEnvironment = {
      ...(yield* hostSync(() => resolver.environmentWithPairedDefaults(environment))),
      DASH_ARTIFACTS_BASE_URL: canonicalArtifactsBaseUrl,
      ELECTROBUN_RELEASES_BASE_URL: canonicalReleasesBaseUrl,
      HUTCH_DEFAULT_CLI: expectedHutchVersion,
      HUTCH_DEFAULT_ELECTROBUN: expectedElectrobunVersion,
    }
    const cacheRoot = yield* hostSync(() =>
      resolver.downloadedHutchRoot(pairedEnvironment, platform, userHome, target)
    )
    const binary = yield* hostNative(() =>
      resolver.resolveHutchBinary({
        environment: pairedEnvironment,
        platform,
        arch,
        userHome,
        installHutch: async () => {
          throw new Error('Global Hutch installer fallback is disabled during release preflight')
        },
      })
    )
    const expectedBinary = join(cacheRoot, 'bin', 'hutch')
    if (resolve(binary) !== resolve(expectedBinary))
      return yield* refuse('Electrobun did not resolve the verified paired Hutch cache executable')
    const resolvedVersion = yield* hostSync(() =>
      resolver.hutchBinaryVersion(binary, pairedEnvironment)
    )
    if (resolvedVersion !== expectedHutchVersion)
      return yield* refuse(
        `Resolved Hutch ${resolvedVersion ?? 'unknown'}; expected ${expectedHutchVersion}`
      )

    return { binary, args: cottontailPreflightArgs, environment: pairedEnvironment }
  })

export function resolvePairedHutch(
  options: ResolvePairedHutchOptions
): Promise<ResolvedPairedHutch> {
  return runHostEffect(resolvePairedHutchEffect(options))
}

function resolverFromProject(cwd: string): HutchResolver {
  const requireFromShell = createRequire(join(cwd, 'package.json'))
  const packageJson = requireFromShell.resolve('electrobun/package.json')
  return requireFromShell(join(dirname(packageJson), 'bin', 'resolve-hutch.cjs')) as HutchResolver
}

function validateRunOwnedHome(environment: HutchEnvironment): void {
  const runnerTemp = environment.RUNNER_TEMP
  const hutchHome = environment.HUTCH_HOME
  if (!runnerTemp || !hutchHome || !isAbsolute(runnerTemp) || !isAbsolute(hutchHome))
    throw new Error('RUNNER_TEMP and run-owned HUTCH_HOME must be absolute paths')
  const resolvedTemp = realpathSync(runnerTemp)
  const resolvedHome = realpathSync(hutchHome)
  if (
    !lstatSync(hutchHome).isDirectory() ||
    !isWithin(resolvedTemp, resolvedHome) ||
    resolvedTemp === resolvedHome
  )
    throw new Error('HUTCH_HOME must be an existing run-owned child directory of RUNNER_TEMP')
}

function emit(output: string | null | undefined, writer: (chunk: string) => void): void {
  if (output) writer(output)
}

function failure(message: string, cause?: unknown): Error {
  const error = new Error(message)
  if (cause !== undefined) error.cause = cause
  return error
}

export function preflightCancellationError(signalName: string): Error {
  const error = failure(`Cottontail preflight cancelled by ${signalName}`)
  error.name = 'AbortError'
  return error
}

export function preflightExitCode(error: unknown): number {
  return (error as { name?: string } | undefined)?.name === 'AbortError' ? 130 : 1
}

/** How one owned command is run, and where its output is written. */
export interface RunOwnedCommandOptions {
  command: string
  args: readonly string[]
  label?: string
  cwd?: string
  env?: HutchEnvironment
  signal?: AbortSignal
  timeoutMs?: number
  terminationGraceMs?: number
  reapTimeoutMs?: number
  captureCommand?: typeof captureCommand
  writeStdout?: (chunk: string) => void
  writeStderr?: (chunk: string) => void
  log?: (message: string) => void
}

/** The options every caller passes through to `runOwnedHutchCommand`. */
export type PassthroughCommandOptions = Omit<RunOwnedCommandOptions, 'command' | 'args' | 'label'>

/** The paired resolution: which executable answered, and how many attempts it took. */
export interface PairedHutchResolution {
  binary: string
  attempts: number
}

export const runOwnedHutchCommandEffect = ({
  command,
  args,
  label = 'Hutch preflight command',
  cwd,
  env,
  signal,
  timeoutMs = cottontailPreflightTimeoutMs,
  terminationGraceMs = 1_000,
  reapTimeoutMs = 2_000,
  captureCommand: capture = captureCommand,
  writeStdout = (chunk) => process.stdout.write(chunk),
  writeStderr = (chunk) => process.stderr.write(chunk),
  log = (message) => process.stdout.write(`${message}\n`),
}: RunOwnedCommandOptions): Effect.Effect<
  CommandResult & { attempts: number },
  HostOperationFailure
> =>
  Effect.gen(function* () {
    if (!command) return yield* refuse(`${label} executable is required`)
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const result = yield* hostNative(() =>
        capture(command, args, {
          cwd,
          env,
          signal,
          timeoutMs,
          terminationGraceMs,
          reapTimeoutMs,
          processGroup: true,
        })
      )
      yield* hostSync(() => {
        emit(result.stdout, writeStdout)
        emit(result.stderr, writeStderr)
      })

      if (result.cancelled || signal?.aborted) {
        return yield* failWith(result.error ?? failure(`${label} was cancelled`))
      }
      if (result.timedOut) {
        if (result.reaped !== true || result.groupExited !== true)
          return yield* failWith(
            failure(
              `${label} timed out; cleanup could not be confirmed; refusing retry`,
              result.error
            )
          )
        if (attempt === 1) {
          yield* hostSync(() => log(`${label} timed out; retrying once after confirmed cleanup.`))
          continue
        }
        return yield* failWith(
          failure(`${label} timed out twice after confirmed cleanup`, result.error)
        )
      }
      if (result.reaped !== true || result.groupExited !== true)
        return yield* failWith(
          failure(`${label} process group exit could not be confirmed`, result.error)
        )
      if (result.error)
        return yield* failWith(failure(`${label} could not start or finish cleanly`, result.error))
      if (result.status !== 0) {
        const exit =
          result.status === null
            ? `signal ${result.signal ?? 'unknown'}`
            : `exit code ${result.status}`
        return yield* failWith(failure(`${label} failed with ${exit}`))
      }
      return { ...result, attempts: attempt }
    }
    // Both attempts either returned or failed above; this keeps the bound exhaustive for the type.
    return yield* refuse(`${label} finished without an outcome`)
  })

export function runOwnedHutchCommand(
  options: RunOwnedCommandOptions
): Promise<CommandResult & { attempts: number }> {
  return runHostEffect(runOwnedHutchCommandEffect(options))
}

function visibleResolverOutput(output: string): string {
  const lines = output.split(/\r?\n/).filter((line) => !line.startsWith(resolverMarker))
  const visible = lines.join('\n')
  return visible && output.endsWith('\n') ? `${visible}\n` : visible
}

type PairedHutchResolutionOptions = PassthroughCommandOptions & {
  resolverCommand?: string
  resolverArgs?: readonly string[]
  writeStdout?: (chunk: string) => void
}

export const runPairedHutchResolutionEffect = ({
  resolverCommand = process.execPath,
  resolverArgs = [fileURLToPath(import.meta.url), '--resolve-paired-hutch'],
  writeStdout = (chunk) => process.stdout.write(chunk),
  ...options
}: PairedHutchResolutionOptions): Effect.Effect<PairedHutchResolution, HostOperationFailure> =>
  Effect.gen(function* () {
    const result = yield* runOwnedHutchCommandEffect({
      ...options,
      command: resolverCommand,
      args: resolverArgs,
      label: 'Paired Hutch resolution',
      writeStdout: (chunk) => emit(visibleResolverOutput(chunk), writeStdout),
    })
    const matches = result.stdout
      .split(/\r?\n/)
      .filter((line: string) => line.startsWith(resolverMarker))
    if (matches.length !== 1)
      return yield* refuse('Paired Hutch resolver did not return exactly one executable path')
    const binary = matches[0].slice(resolverMarker.length)
    if (!isAbsolute(binary))
      return yield* refuse('Paired Hutch resolver returned a non-absolute executable path')
    return { binary, attempts: result.attempts }
  })

export function runPairedHutchResolution(
  options: PairedHutchResolutionOptions = {}
): Promise<PairedHutchResolution> {
  return runHostEffect(runPairedHutchResolutionEffect(options))
}

type HutchCottontailPreflightOptions = PassthroughCommandOptions & {
  binary: string
  args?: readonly string[]
}

export const runHutchCottontailPreflightEffect = ({
  binary,
  args = cottontailPreflightArgs,
  ...options
}: HutchCottontailPreflightOptions) =>
  runOwnedHutchCommandEffect({
    ...options,
    command: binary,
    args,
    label: 'Pinned Hutch Cottontail preflight',
  }).pipe(Effect.map((result) => ({ attempts: result.attempts, status: 0 as const })))

export function runHutchCottontailPreflight(
  options: HutchCottontailPreflightOptions
): Promise<{ attempts: number; status: 0 }> {
  return runHostEffect(runHutchCottontailPreflightEffect(options))
}

export interface ResolveHutchForProcessOptions {
  cwd?: string
  environment?: HutchEnvironment
  platform?: string
  arch?: string
  userHome?: string
  resolver?: HutchResolver
  writeStdout?: (output: string) => void
}

export const resolveHutchForProcessEffect = ({
  cwd = process.cwd(),
  environment = process.env,
  platform = process.platform,
  arch = process.arch,
  userHome = homedir(),
  resolver,
  writeStdout = (output) => process.stdout.write(output),
}: ResolveHutchForProcessOptions = {}): Effect.Effect<ResolvedPairedHutch, HostOperationFailure> =>
  Effect.gen(function* () {
    const target = yield* hostSync(() => nativeLinuxTarget(platform, arch))
    yield* hostSync(() => validateRunOwnedHome(environment))
    const pairedResolver = resolver ?? (yield* hostSync(() => resolverFromProject(cwd)))
    const resolved = yield* resolvePairedHutchEffect({
      resolver: pairedResolver,
      environment,
      platform,
      arch,
      userHome,
    })
    const expectedBinary = ownedPairedBinary(environment, target)
    if (resolve(resolved.binary) !== resolve(expectedBinary))
      return yield* refuse('Resolved Hutch executable is outside the run-owned paired cache')
    yield* hostSync(() => writeStdout(`${resolverMarker}${resolved.binary}\n`))
    return resolved
  })

export function resolveHutchForProcess(
  options: ResolveHutchForProcessOptions = {}
): Promise<ResolvedPairedHutch> {
  return runHostEffect(resolveHutchForProcessEffect(options))
}

/**
 * The signals this module answers to, so a test can hand it its own emitter.
 *
 * `once` and `removeListener` are declared as the module uses them: the source they answer with is
 * not read, so naming a process's own `this` would force every emitter to be a process.
 */
export interface SignalSource {
  once(event: string, listener: (...args: unknown[]) => void): unknown
  removeListener(event: string, listener: (...args: unknown[]) => void): unknown
}

/** The whole preflight: resolve the paired Hutch, then prove Cottontail answers. */
export interface RunCottontailPreflightOptions {
  cwd?: string
  environment?: HutchEnvironment
  platform?: string
  arch?: string
  signalSource?: SignalSource
  // The preflight checks the binary the resolution names; a resolver may answer more than that.
  resolveHutch?: (options: {
    cwd?: string
    env?: HutchEnvironment
    signal?: AbortSignal
  }) => Promise<{ binary: string }>
  runPreflight?: (options: {
    binary: string
    cwd?: string
    env?: HutchEnvironment
    signal?: AbortSignal
  }) => Promise<{ attempts: number; status: 0 }>
  writeLog?: (message: string) => void
}

export const runCottontailPreflightEffect = ({
  cwd = process.cwd(),
  environment = process.env,
  platform = process.platform,
  arch = process.arch,
  signalSource = process,
  resolveHutch = runPairedHutchResolution,
  runPreflight = runHutchCottontailPreflight,
  writeLog = (message) => console.log(message),
}: RunCottontailPreflightOptions = {}): Effect.Effect<
  { attempts: number; status: 0 },
  HostOperationFailure
> =>
  Effect.gen(function* () {
    const target = yield* hostSync(() => nativeLinuxTarget(platform, arch))
    yield* hostSync(() => validateRunOwnedHome(environment))
    if (environment.DASH_ARTIFACTS_BASE_URL !== canonicalArtifactsBaseUrl)
      return yield* refuse(`Expected canonical artifact host ${canonicalArtifactsBaseUrl}`)
    if (
      environment.ELECTROBUN_RELEASES_BASE_URL &&
      environment.ELECTROBUN_RELEASES_BASE_URL !== canonicalReleasesBaseUrl
    )
      return yield* refuse(
        `Expected trusted Electrobun releases source ${canonicalReleasesBaseUrl}`
      )

    // SIGINT and SIGTERM cancel the owned commands through one signal; the listeners are scoped
    // to the run, so they are removed however it ends.
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const controller = yield* Effect.acquireRelease(
          Effect.sync(() => {
            const owned = new AbortController()
            let caughtSignal: string | undefined
            const abort = (signalName: string): void => {
              if (caughtSignal) return
              caughtSignal = signalName
              owned.abort(preflightCancellationError(signalName))
            }
            const onSigint = () => abort('SIGINT')
            const onSigterm = () => abort('SIGTERM')
            signalSource.once('SIGINT', onSigint)
            signalSource.once('SIGTERM', onSigterm)
            return { owned, onSigint, onSigterm }
          }),
          ({ onSigint, onSigterm }) =>
            Effect.sync(() => {
              signalSource.removeListener('SIGINT', onSigint)
              signalSource.removeListener('SIGTERM', onSigterm)
            })
        ).pipe(Effect.map(({ owned }) => owned))
        const resolution = yield* hostNative(() =>
          resolveHutch({
            cwd,
            env: environment,
            signal: controller.signal,
          })
        )
        const expectedBinary = ownedPairedBinary(environment, target)
        if (resolve(resolution.binary) !== resolve(expectedBinary))
          return yield* refuse(
            'Paired Hutch resolution returned a path outside the run-owned cache'
          )
        const result = yield* hostNative(() =>
          runPreflight({
            binary: resolution.binary,
            cwd,
            env: environment,
            signal: controller.signal,
          })
        )
        yield* hostSync(() =>
          writeLog(
            `Pinned Cottontail ${cottontailPreflightArgs[2]} is available in the verified Hutch release store.`
          )
        )
        return result
      })
    )
  })

export function runCottontailPreflight(
  options: RunCottontailPreflightOptions = {}
): Promise<{ attempts: number; status: 0 }> {
  return runHostEffect(runCottontailPreflightEffect(options))
}

/** The command line the release build runs. */
export interface RunCottontailPreflightCliOptions {
  argv?: readonly string[]
  resolveHutch?: () => Promise<unknown>
  runPreflight?: () => Promise<unknown>
  writeError?: (message: string) => void
  setExitCode?: (code: number) => void
}

export const runCottontailPreflightCliEffect = ({
  argv = process.argv,
  resolveHutch = () => resolveHutchForProcess(),
  runPreflight = () => runCottontailPreflight(),
  writeError = (message) => console.error(message),
  setExitCode = (code) => {
    process.exitCode = code
  },
}: RunCottontailPreflightCliOptions = {}): Effect.Effect<void> =>
  hostNative(() => (argv[2] === '--resolve-paired-hutch' ? resolveHutch() : runPreflight())).pipe(
    Effect.asVoid,
    Effect.catch(({ original }) =>
      Effect.sync(() => {
        writeError(original instanceof Error ? original.message : String(original))
        setExitCode(preflightExitCode(original))
      })
    )
  )

export function runCottontailPreflightCli(
  options: RunCottontailPreflightCliOptions = {}
): Promise<void> {
  return runHostEffect(runCottontailPreflightCliEffect(options))
}

export async function runIfEntrypoint({
  argv = process.argv,
  modulePath = fileURLToPath(import.meta.url),
  run = runCottontailPreflightCli,
} = {}) {
  if (!argv[1] || resolve(argv[1]) !== resolve(modulePath)) return
  await run({ argv })
}

void runIfEntrypoint()
