import { createRequire } from 'node:module'
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { captureCommand, type CommandResult } from '../ci/docker-pull-backoff.ts'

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

export async function resolvePairedHutch({
  resolver,
  environment,
  platform = process.platform,
  arch = process.arch,
  userHome = homedir(),
}: ResolvePairedHutchOptions): Promise<ResolvedPairedHutch> {
  const target = nativeLinuxTarget(platform, arch)
  if (resolver.ELECTROBUN_VERSION !== expectedElectrobunVersion)
    throw new Error(`Release requires Electrobun ${expectedElectrobunVersion}`)
  if (resolver.PAIRED_HUTCH_VERSION !== expectedHutchVersion)
    throw new Error(`Release requires paired Hutch ${expectedHutchVersion}`)
  if (environment.DASH_ARTIFACTS_BASE_URL !== canonicalArtifactsBaseUrl)
    throw new Error(
      `Cottontail preflight requires the canonical artifact host ${canonicalArtifactsBaseUrl}`
    )
  if (
    environment.ELECTROBUN_RELEASES_BASE_URL &&
    environment.ELECTROBUN_RELEASES_BASE_URL !== canonicalReleasesBaseUrl
  )
    throw new Error(`Hutch releases must come from ${canonicalReleasesBaseUrl}`)
  if (environment.ELECTROBUN_HUTCH_BINARY)
    throw new Error('Cottontail preflight rejects ELECTROBUN_HUTCH_BINARY overrides')
  if (!environment.HUTCH_HOME || !isAbsolute(environment.HUTCH_HOME))
    throw new Error('Cottontail preflight requires a run-owned absolute HUTCH_HOME')

  const pairedEnvironment = {
    ...resolver.environmentWithPairedDefaults(environment),
    DASH_ARTIFACTS_BASE_URL: canonicalArtifactsBaseUrl,
    ELECTROBUN_RELEASES_BASE_URL: canonicalReleasesBaseUrl,
    HUTCH_DEFAULT_CLI: expectedHutchVersion,
    HUTCH_DEFAULT_ELECTROBUN: expectedElectrobunVersion,
  }
  const cacheRoot = resolver.downloadedHutchRoot(pairedEnvironment, platform, userHome, target)
  const binary = await resolver.resolveHutchBinary({
    environment: pairedEnvironment,
    platform,
    arch,
    userHome,
    installHutch: async () => {
      throw new Error('Global Hutch installer fallback is disabled during release preflight')
    },
  })
  const expectedBinary = join(cacheRoot, 'bin', 'hutch')
  if (resolve(binary) !== resolve(expectedBinary))
    throw new Error('Electrobun did not resolve the verified paired Hutch cache executable')
  const resolvedVersion = resolver.hutchBinaryVersion(binary, pairedEnvironment)
  if (resolvedVersion !== expectedHutchVersion)
    throw new Error(
      `Resolved Hutch ${resolvedVersion ?? 'unknown'}; expected ${expectedHutchVersion}`
    )

  return { binary, args: cottontailPreflightArgs, environment: pairedEnvironment }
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

export async function runOwnedHutchCommand({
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
}: RunOwnedCommandOptions): Promise<CommandResult & { attempts: number }> {
  if (!command) throw new Error(`${label} executable is required`)
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const result = await capture(command, args, {
      cwd,
      env,
      signal,
      timeoutMs,
      terminationGraceMs,
      reapTimeoutMs,
      processGroup: true,
    })
    emit(result.stdout, writeStdout)
    emit(result.stderr, writeStderr)

    if (result.cancelled || signal?.aborted) {
      throw result.error ?? failure(`${label} was cancelled`)
    }
    if (result.timedOut) {
      if (result.reaped !== true || result.groupExited !== true)
        throw failure(
          `${label} timed out; cleanup could not be confirmed; refusing retry`,
          result.error
        )
      if (attempt === 1) {
        log(`${label} timed out; retrying once after confirmed cleanup.`)
        continue
      }
      throw failure(`${label} timed out twice after confirmed cleanup`, result.error)
    }
    if (result.reaped !== true || result.groupExited !== true)
      throw failure(`${label} process group exit could not be confirmed`, result.error)
    if (result.error) throw failure(`${label} could not start or finish cleanly`, result.error)
    if (result.status !== 0) {
      const exit =
        result.status === null
          ? `signal ${result.signal ?? 'unknown'}`
          : `exit code ${result.status}`
      throw failure(`${label} failed with ${exit}`)
    }
    return { ...result, attempts: attempt }
  }
  // Both attempts either returned or threw above; this keeps the bound exhaustive for the type.
  throw new Error(`${label} finished without an outcome`)
}

function visibleResolverOutput(output: string): string {
  const lines = output.split(/\r?\n/).filter((line) => !line.startsWith(resolverMarker))
  const visible = lines.join('\n')
  return visible && output.endsWith('\n') ? `${visible}\n` : visible
}

export async function runPairedHutchResolution({
  resolverCommand = process.execPath,
  resolverArgs = [fileURLToPath(import.meta.url), '--resolve-paired-hutch'],
  writeStdout = (chunk) => process.stdout.write(chunk),
  ...options
}: PassthroughCommandOptions & {
  resolverCommand?: string
  resolverArgs?: readonly string[]
  writeStdout?: (chunk: string) => void
}): Promise<PairedHutchResolution> {
  const result = await runOwnedHutchCommand({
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
    throw new Error('Paired Hutch resolver did not return exactly one executable path')
  const binary = matches[0].slice(resolverMarker.length)
  if (!isAbsolute(binary))
    throw new Error('Paired Hutch resolver returned a non-absolute executable path')
  return { binary, attempts: result.attempts }
}

export async function runHutchCottontailPreflight({
  binary,
  args = cottontailPreflightArgs,
  ...options
}: PassthroughCommandOptions & {
  binary: string
  args?: readonly string[]
}): Promise<{ attempts: number; status: 0 }> {
  const result = await runOwnedHutchCommand({
    ...options,
    command: binary,
    args,
    label: 'Pinned Hutch Cottontail preflight',
  })
  return { attempts: result.attempts, status: 0 }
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

export async function resolveHutchForProcess({
  cwd = process.cwd(),
  environment = process.env,
  platform = process.platform,
  arch = process.arch,
  userHome = homedir(),
  resolver,
  writeStdout = (output) => process.stdout.write(output),
}: ResolveHutchForProcessOptions = {}): Promise<ResolvedPairedHutch> {
  const target = nativeLinuxTarget(platform, arch)
  validateRunOwnedHome(environment)
  const pairedResolver = resolver ?? resolverFromProject(cwd)
  const resolved = await resolvePairedHutch({
    resolver: pairedResolver,
    environment,
    platform,
    arch,
    userHome,
  })
  const expectedBinary = ownedPairedBinary(environment, target)
  if (resolve(resolved.binary) !== resolve(expectedBinary))
    throw new Error('Resolved Hutch executable is outside the run-owned paired cache')
  writeStdout(`${resolverMarker}${resolved.binary}\n`)
  return resolved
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

export async function runCottontailPreflight({
  cwd = process.cwd(),
  environment = process.env,
  platform = process.platform,
  arch = process.arch,
  signalSource = process,
  resolveHutch = runPairedHutchResolution,
  runPreflight = runHutchCottontailPreflight,
  writeLog = (message) => console.log(message),
}: RunCottontailPreflightOptions = {}): Promise<{ attempts: number; status: 0 }> {
  const target = nativeLinuxTarget(platform, arch)
  validateRunOwnedHome(environment)
  if (environment.DASH_ARTIFACTS_BASE_URL !== canonicalArtifactsBaseUrl)
    throw new Error(`Expected canonical artifact host ${canonicalArtifactsBaseUrl}`)
  if (
    environment.ELECTROBUN_RELEASES_BASE_URL &&
    environment.ELECTROBUN_RELEASES_BASE_URL !== canonicalReleasesBaseUrl
  )
    throw new Error(`Expected trusted Electrobun releases source ${canonicalReleasesBaseUrl}`)

  const controller = new AbortController()
  let caughtSignal: string | undefined
  const abort = (signalName: string): void => {
    if (caughtSignal) return
    caughtSignal = signalName
    controller.abort(preflightCancellationError(signalName))
  }
  const onSigint = () => abort('SIGINT')
  const onSigterm = () => abort('SIGTERM')
  signalSource.once('SIGINT', onSigint)
  signalSource.once('SIGTERM', onSigterm)
  try {
    const resolution = await resolveHutch({
      cwd,
      env: environment,
      signal: controller.signal,
    })
    const expectedBinary = ownedPairedBinary(environment, target)
    if (resolve(resolution.binary) !== resolve(expectedBinary))
      throw new Error('Paired Hutch resolution returned a path outside the run-owned cache')
    const result = await runPreflight({
      binary: resolution.binary,
      cwd,
      env: environment,
      signal: controller.signal,
    })
    writeLog(
      `Pinned Cottontail ${cottontailPreflightArgs[2]} is available in the verified Hutch release store.`
    )
    return result
  } finally {
    signalSource.removeListener('SIGINT', onSigint)
    signalSource.removeListener('SIGTERM', onSigterm)
  }
}

/** The command line the release build runs. */
export interface RunCottontailPreflightCliOptions {
  argv?: readonly string[]
  resolveHutch?: () => Promise<unknown>
  runPreflight?: () => Promise<unknown>
  writeError?: (message: string) => void
  setExitCode?: (code: number) => void
}

export async function runCottontailPreflightCli({
  argv = process.argv,
  resolveHutch = () => resolveHutchForProcess(),
  runPreflight = () => runCottontailPreflight(),
  writeError = (message) => console.error(message),
  setExitCode = (code) => {
    process.exitCode = code
  },
}: RunCottontailPreflightCliOptions = {}): Promise<void> {
  try {
    const running = argv[2] === '--resolve-paired-hutch' ? resolveHutch() : runPreflight()
    await running
  } catch (error) {
    writeError(error instanceof Error ? error.message : String(error))
    setExitCode(preflightExitCode(error))
  }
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
