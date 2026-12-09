import { createRequire } from 'node:module'
import { lstatSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { captureCommand } from '../ci/docker-pull-backoff.mjs'

export const cottontailPreflightArgs = Object.freeze(['cottontail', 'path', '0.5.0'])
export const cottontailPreflightTimeoutMs = 180_000
export const canonicalArtifactsBaseUrl = 'https://electrobun-artifacts.blackboard.sh'
export const canonicalReleasesBaseUrl =
  'https://github.com/blackboardsh/electrobun/releases/download'
const expectedElectrobunVersion = '2.0.5'
const expectedHutchVersion = '0.28.2'
const resolverMarker = 'ADEA_HUTCH_BINARY='

function nativeLinuxTarget(platform, arch) {
  if (platform !== 'linux' || (arch !== 'x64' && arch !== 'arm64'))
    throw new Error('Cottontail preflight requires native Linux x64 or ARM64')
  return `linux-${arch}`
}

function ownedPairedBinary(environment, target) {
  return join(
    resolve(environment.HUTCH_HOME),
    'npm',
    'electrobun',
    expectedElectrobunVersion,
    target,
    'bin',
    'hutch'
  )
}

function isWithin(parent, candidate) {
  const path = relative(parent, candidate)
  return path === '' || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path))
}

export async function resolvePairedHutch({
  resolver,
  environment,
  platform = process.platform,
  arch = process.arch,
  userHome = homedir(),
}) {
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

function resolverFromProject(cwd) {
  const requireFromShell = createRequire(join(cwd, 'package.json'))
  const packageJson = requireFromShell.resolve('electrobun/package.json')
  return requireFromShell(join(dirname(packageJson), 'bin', 'resolve-hutch.cjs'))
}

function validateRunOwnedHome(environment) {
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

function emit(output, writer) {
  if (output) writer(output)
}

function failure(message, cause) {
  const error = new Error(message)
  if (cause !== undefined) error.cause = cause
  return error
}

export function preflightCancellationError(signalName) {
  const error = failure(`Cottontail preflight cancelled by ${signalName}`)
  error.name = 'AbortError'
  return error
}

export function preflightExitCode(error) {
  return error?.name === 'AbortError' ? 130 : 1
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
}) {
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
}

function visibleResolverOutput(output) {
  const lines = output.split(/\r?\n/).filter((line) => !line.startsWith(resolverMarker))
  const visible = lines.join('\n')
  return visible && output.endsWith('\n') ? `${visible}\n` : visible
}

export async function runPairedHutchResolution({
  resolverCommand = process.execPath,
  resolverArgs = [fileURLToPath(import.meta.url), '--resolve-paired-hutch'],
  writeStdout = (chunk) => process.stdout.write(chunk),
  ...options
}) {
  const result = await runOwnedHutchCommand({
    ...options,
    command: resolverCommand,
    args: resolverArgs,
    label: 'Paired Hutch resolution',
    writeStdout: (chunk) => emit(visibleResolverOutput(chunk), writeStdout),
  })
  const matches = result.stdout.split(/\r?\n/).filter((line) => line.startsWith(resolverMarker))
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
}) {
  const result = await runOwnedHutchCommand({
    ...options,
    command: binary,
    args,
    label: 'Pinned Hutch Cottontail preflight',
  })
  return { attempts: result.attempts, status: 0 }
}

export async function resolveHutchForProcess({
  cwd = process.cwd(),
  environment = process.env,
  platform = process.platform,
  arch = process.arch,
  userHome = homedir(),
  resolver,
  writeStdout = (output) => process.stdout.write(output),
} = {}) {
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

export async function runCottontailPreflight({
  cwd = process.cwd(),
  environment = process.env,
  platform = process.platform,
  arch = process.arch,
  signalSource = process,
  resolveHutch = runPairedHutchResolution,
  runPreflight = runHutchCottontailPreflight,
  writeLog = (message) => console.log(message),
} = {}) {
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
  let caughtSignal
  const abort = (signalName) => {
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

export async function runCottontailPreflightCli({
  argv = process.argv,
  resolveHutch = () => resolveHutchForProcess(),
  runPreflight = () => runCottontailPreflight(),
  writeError = (message) => console.error(message),
  setExitCode = (code) => {
    process.exitCode = code
  },
} = {}) {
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
