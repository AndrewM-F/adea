import { expect, test } from 'bun:test'
import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  cottontailPreflightArgs,
  canonicalReleasesBaseUrl,
  canonicalArtifactsBaseUrl,
  preflightCancellationError,
  preflightExitCode,
  resolvePairedHutch,
  resolveHutchForProcess,
  runCottontailPreflight,
  runCottontailPreflightCli,
  runIfEntrypoint,
  runHutchCottontailPreflight,
  runPairedHutchResolution,
  type HutchResolver,
} from './hutch-cottontail-preflight.ts'

const fixture = fileURLToPath(new URL('../fixtures/hutch-preflight-child.ts', import.meta.url))
const resolverFixture = fileURLToPath(
  new URL('../fixtures/hutch-preflight-electrobun-resolver.cjs', import.meta.url)
)
const resolverChildFixture = fileURLToPath(
  new URL('../fixtures/hutch-preflight-resolver-child.ts', import.meta.url)
)
const bounds = { timeoutMs: 1_200, terminationGraceMs: 50, reapTimeoutMs: 1_500 }
// For children that finish or are cancelled by the test: only a stall should ever meet a timeout, and
// a busy runner can take longer than the short bound just to start one.
const unhurried = { ...bounds, timeoutMs: 30_000 }

/** The capture seam the preflight takes, so a test answers without spawning anything. */
type CaptureCommand = typeof import('../ci/docker-pull-backoff.ts').captureCommand

const captureWithOutput = (output: string) => async () => ({
  stdout: output,
  stderr: '',
  status: 0,
  signal: null,
  error: undefined,
  cancelled: false,
  timedOut: false,
  reaped: true,
  groupExited: true,
})

function scratch() {
  return mkdtempSync(join(tmpdir(), 'adea-cottontail-preflight-'))
}

async function waitForFile(path: string) {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    try {
      return readFileSync(path, 'utf8')
    } catch {
      await Bun.sleep(20)
    }
  }
  throw new Error(`timed out waiting for ${path}`)
}

function fixtureRun(directory: string, mode: string, stateFile?: string) {
  const hutchHome = join(directory, 'hutch-home')
  mkdirSync(hutchHome)
  return runHutchCottontailPreflight({
    binary: process.execPath,
    args: [fixture, mode, stateFile ?? join(directory, 'state')],
    cwd: directory,
    env: {
      ...process.env,
      HUTCH_HOME: hutchHome,
      DASH_ARTIFACTS_BASE_URL: 'https://electrobun-artifacts.blackboard.sh',
    },
    ...(mode.startsWith('hang') ? bounds : unhurried),
    writeStdout: (chunk) => stdout.push(chunk),
    writeStderr: (chunk) => stderr.push(chunk),
    log: (message) => stdout.push(`${message}\n`),
  })
}

function resolverProject(directory: string, mode: string, statePath: string) {
  const runnerTemp = join(directory, 'runner-temp')
  const hutchHome = join(runnerTemp, 'hutch-home')
  const resolverDirectory = join(directory, 'node_modules/electrobun/bin')
  mkdirSync(hutchHome, { recursive: true })
  mkdirSync(resolverDirectory, { recursive: true })
  writeFileSync(join(directory, 'package.json'), '{"name":"resolver-boundary-test"}\n')
  writeFileSync(
    join(directory, 'node_modules/electrobun/package.json'),
    '{"name":"electrobun","version":"2.0.5"}\n'
  )
  writeFileSync(join(resolverDirectory, 'resolve-hutch.cjs'), readFileSync(resolverFixture, 'utf8'))
  return {
    RUNNER_TEMP: runnerTemp,
    HUTCH_HOME: hutchHome,
    DASH_ARTIFACTS_BASE_URL: 'https://electrobun-artifacts.blackboard.sh',
    ELECTROBUN_RELEASES_BASE_URL: canonicalReleasesBaseUrl,
    ADEA_TEST_RESOLVER_MODE: mode,
    ADEA_TEST_RESOLVER_STATE: statePath,
  }
}

function pairedEnvironment(overrides: Record<string, string> = {}) {
  return {
    HUTCH_HOME: '/runner/adea-hutch-owned',
    DASH_ARTIFACTS_BASE_URL: canonicalArtifactsBaseUrl,
    ELECTROBUN_RELEASES_BASE_URL: canonicalReleasesBaseUrl,
    ...overrides,
  }
}

function pairedResolver(overrides: Record<string, unknown> = {}) {
  const root = '/runner/adea-hutch-owned/npm/electrobun/2.0.5/linux-x64'
  return {
    ELECTROBUN_VERSION: '2.0.5',
    PAIRED_HUTCH_VERSION: '0.28.2',
    environmentWithPairedDefaults: (environment: Record<string, string>) => ({ ...environment }),
    downloadedHutchRoot: () => root,
    resolveHutchBinary: async () => join(root, 'bin', 'hutch'),
    hutchBinaryVersion: () => '0.28.2',
    ...overrides,
  }
}

function ownedEnvironment(directory: string, overrides: Record<string, string> = {}) {
  const runnerTemp = join(directory, 'runner-temp')
  const hutchHome = join(runnerTemp, 'hutch-home')
  mkdirSync(hutchHome, { recursive: true })
  return {
    RUNNER_TEMP: runnerTemp,
    HUTCH_HOME: hutchHome,
    DASH_ARTIFACTS_BASE_URL: canonicalArtifactsBaseUrl,
    ELECTROBUN_RELEASES_BASE_URL: canonicalReleasesBaseUrl,
    ...overrides,
  }
}

let stdout: string[] = []
let stderr: string[] = []

test('preflight uses the exact Cottontail version and a cached paired Hutch executable', async () => {
  const environment = {
    HUTCH_HOME: '/runner/adea-hutch-owned',
    HUTCH_DEFAULT_CLI: '0.28.2',
    HUTCH_DEFAULT_ELECTROBUN: '2.0.5',
    DASH_ARTIFACTS_BASE_URL: 'https://electrobun-artifacts.blackboard.sh',
    ELECTROBUN_RELEASES_BASE_URL: 'https://github.com/blackboardsh/electrobun/releases/download',
  }
  const expectedRoot = join(environment.HUTCH_HOME, 'npm/electrobun/2.0.5/linux-x64')
  const resolver: HutchResolver = {
    ELECTROBUN_VERSION: '2.0.5',
    PAIRED_HUTCH_VERSION: '0.28.2',
    downloadedHutchRoot: () => expectedRoot,
    environmentWithPairedDefaults: (env) => ({
      ...env,
      HUTCH_DEFAULT_CLI: '0.28.2',
      HUTCH_DEFAULT_ELECTROBUN: '2.0.5',
    }),
    resolveHutchBinary: async (options) => {
      expect(options.environment.HUTCH_HOME).toBe(environment.HUTCH_HOME)
      expect(options.environment.ELECTROBUN_RELEASES_BASE_URL).toBe(
        'https://github.com/blackboardsh/electrobun/releases/download'
      )
      expect(options.installHutch).toBeFunction()
      return join(expectedRoot, 'bin/hutch')
    },
    hutchBinaryVersion: () => '0.28.2',
  }
  await expect(
    resolvePairedHutch({
      resolver,
      environment,
      platform: 'linux',
      arch: 'x64',
      userHome: '/runner/user',
    })
  ).resolves.toEqual({
    binary: join(expectedRoot, 'bin/hutch'),
    args: cottontailPreflightArgs,
    environment: expect.objectContaining({
      HUTCH_DEFAULT_CLI: '0.28.2',
      HUTCH_DEFAULT_ELECTROBUN: '2.0.5',
      HUTCH_HOME: environment.HUTCH_HOME,
      DASH_ARTIFACTS_BASE_URL: 'https://electrobun-artifacts.blackboard.sh',
      ELECTROBUN_RELEASES_BASE_URL: 'https://github.com/blackboardsh/electrobun/releases/download',
    }),
  })
})

test('paired resolution disables the unbounded global Hutch installer fallback', async () => {
  const environment = {
    HUTCH_HOME: '/runner/adea-hutch-owned',
    DASH_ARTIFACTS_BASE_URL: 'https://electrobun-artifacts.blackboard.sh',
    ELECTROBUN_RELEASES_BASE_URL: 'https://github.com/blackboardsh/electrobun/releases/download',
  }
  let fallbackCalls = 0
  const resolver = {
    ELECTROBUN_VERSION: '2.0.5',
    PAIRED_HUTCH_VERSION: '0.28.2',
    environmentWithPairedDefaults: (env: Record<string, string>) => ({ ...env }),
    downloadedHutchRoot: () => '/runner/adea-hutch-owned/npm/electrobun/2.0.5/linux-x64',
    resolveHutchBinary: async ({
      installHutch,
    }: {
      installHutch: (args: unknown) => Promise<void>
    }) => {
      await installHutch({ channel: 'production' })
      fallbackCalls += 1
      return '/unreachable'
    },
    hutchBinaryVersion: () => '0.28.2',
  }
  await expect(
    resolvePairedHutch({
      resolver,
      environment,
      platform: 'linux',
      arch: 'x64',
      userHome: '/runner/user',
    })
  ).rejects.toThrow('Global Hutch installer fallback is disabled during release preflight')
  expect(fallbackCalls).toBe(0)
})

test('paired resolution rejects a noncanonical Electrobun releases source', async () => {
  const environment = {
    HUTCH_HOME: '/runner/adea-hutch-owned',
    DASH_ARTIFACTS_BASE_URL: 'https://electrobun-artifacts.blackboard.sh',
    ELECTROBUN_RELEASES_BASE_URL: 'https://example.invalid/releases',
  }
  const resolver: HutchResolver = {
    ELECTROBUN_VERSION: '2.0.5',
    PAIRED_HUTCH_VERSION: '0.28.2',
    environmentWithPairedDefaults: (env) => ({ ...env }),
    downloadedHutchRoot: () => '/runner/adea-hutch-owned/npm/electrobun/2.0.5/linux-x64',
    resolveHutchBinary: async () => {
      throw new Error('resolver should not run')
    },
    hutchBinaryVersion: () => '0.28.2',
  }
  await expect(
    resolvePairedHutch({
      resolver,
      environment,
      platform: 'linux',
      arch: 'x64',
      userHome: '/runner/user',
    })
  ).rejects.toThrow(`Hutch releases must come from ${canonicalReleasesBaseUrl}`)
})

test('the actual resolver child boundary fails closed before a global install fallback', async () => {
  const directory = scratch()
  const state = join(directory, 'attempts')
  const globalInstallStarted = join(directory, 'global-install-started')
  const env = {
    ...process.env,
    ...resolverProject(directory, 'paired-failure', state),
    ADEA_TEST_GLOBAL_INSTALL_STARTED: globalInstallStarted,
  }
  const resolverStderr: string[] = []
  try {
    await expect(
      runPairedHutchResolution({
        cwd: directory,
        env,
        resolverArgs: [resolverChildFixture],
        ...unhurried,
        writeStderr: (chunk) => resolverStderr.push(chunk),
      })
    ).rejects.toThrow('Paired Hutch resolution failed with exit code 1')
    expect(readFileSync(state, 'utf8')).toBe('1')
    expect(resolverStderr.join('')).toContain('Global Hutch installer fallback is disabled')
    expect(() => readFileSync(globalInstallStarted, 'utf8')).toThrow()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the actual resolver child boundary terminates a stalled paired resolution and retries once', async () => {
  const directory = scratch()
  const state = join(directory, 'attempts')
  const env = { ...process.env, ...resolverProject(directory, 'stall-once', state) }
  try {
    const result = await runPairedHutchResolution({
      cwd: directory,
      env,
      resolverArgs: [resolverChildFixture],
      ...bounds,
    })
    expect(result).toMatchObject({
      binary: join(env.HUTCH_HOME, 'npm/electrobun/2.0.5/linux-x64/bin/hutch'),
      attempts: 2,
    })
    expect(readFileSync(state, 'utf8')).toBe('2')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('the resolver boundary stops after two stalled attempts', async () => {
  const directory = scratch()
  const state = join(directory, 'attempts')
  const env = { ...process.env, ...resolverProject(directory, 'stall-always', state) }
  try {
    await expect(
      runPairedHutchResolution({
        cwd: directory,
        env,
        resolverArgs: [resolverChildFixture],
        ...bounds,
      })
    ).rejects.toThrow('Paired Hutch resolution timed out twice after confirmed cleanup')
    expect(readFileSync(state, 'utf8')).toBe('2')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('SIGTERM cancellation is represented as AbortError and maps to status 130', () => {
  const error = preflightCancellationError('SIGTERM')
  expect(error.name).toBe('AbortError')
  expect(preflightExitCode(error)).toBe(130)
  expect(preflightExitCode(new Error('ordinary failure'))).toBe(1)
})

test('paired resolver failure is surfaced without invoking its global installer fallback', async () => {
  const directory = scratch()
  const state = join(directory, 'attempts')
  stderr = []
  try {
    await expect(
      runPairedHutchResolution({
        resolverCommand: process.execPath,
        resolverArgs: [fixture, 'resolve-failure', state],
        cwd: directory,
        env: process.env,
        ...unhurried,
        writeStderr: (chunk) => stderr.push(chunk),
      })
    ).rejects.toThrow('Paired Hutch resolution failed with exit code 37')
    expect(readFileSync(state, 'utf8')).toBe('1')
    expect(stderr.join('')).toContain('paired artifact resolution fixture failure')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('paired resolver stall is terminated, reaped, then retried once within its bound', async () => {
  const directory = scratch()
  const state = join(directory, 'attempts')
  stdout = []
  stderr = []
  try {
    const result = await runPairedHutchResolution({
      resolverCommand: process.execPath,
      resolverArgs: [fixture, 'resolve-hang-once', state],
      cwd: directory,
      env: process.env,
      ...bounds,
      writeStdout: (chunk) => stdout.push(chunk),
      writeStderr: (chunk) => stderr.push(chunk),
      log: (message) => stdout.push(`${message}\n`),
    })
    expect(result).toMatchObject({ binary: process.execPath, attempts: 2 })
    expect(readFileSync(state, 'utf8')).toBe('2')
    expect(stdout.join('')).toContain('retrying once after confirmed cleanup')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('success runs the pinned Cottontail path command once and retains its output', async () => {
  const directory = scratch()
  stdout = []
  stderr = []
  try {
    const result = await fixtureRun(directory, 'success')
    expect(result).toMatchObject({ attempts: 1, status: 0 })
    expect(cottontailPreflightArgs).toEqual(['cottontail', 'path', '0.5.0'])
    expect(stdout.join('')).toContain(`HUTCH_HOME=${join(directory, 'hutch-home')}`)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('timeout retries once only after the owned process group is reaped', async () => {
  const directory = scratch()
  const state = join(directory, 'attempts')
  stdout = []
  stderr = []
  try {
    const result = await fixtureRun(directory, 'hang-once', state)
    expect(result).toMatchObject({ attempts: 2, status: 0 })
    expect(readFileSync(state, 'utf8')).toBe('2')
    expect(stdout.join('')).toContain('retrying once after confirmed cleanup')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('two command timeouts fail after exactly two attempts', async () => {
  const directory = scratch()
  const state = join(directory, 'attempts')
  stdout = []
  stderr = []
  try {
    await expect(fixtureRun(directory, 'hang-always', state)).rejects.toThrow(
      'timed out twice after confirmed cleanup'
    )
    expect(readFileSync(state, 'utf8')).toBe('2')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('nonzero failure preserves diagnostics and is never retried', async () => {
  const directory = scratch()
  const state = join(directory, 'attempts')
  stdout = []
  stderr = []
  try {
    await expect(fixtureRun(directory, 'nonzero', state)).rejects.toThrow('exit code 23')
    expect(readFileSync(state, 'utf8')).toBe('1')
    expect(stderr.join('')).toContain('manifest integrity fixture failure')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('an unconfirmed timeout cleanup fails closed without retrying', async () => {
  const directory = scratch()
  const state = join(directory, 'attempts')
  stdout = []
  stderr = []
  let captureCalls = 0
  const capture: CaptureCommand = async (command, args, options) => {
    captureCalls += 1
    const result = await import('../ci/docker-pull-backoff.ts').then(({ captureCommand }) =>
      captureCommand(command, args, options as never)
    )
    return { ...result, groupExited: false }
  }
  try {
    await expect(
      runHutchCottontailPreflight({
        binary: process.execPath,
        args: [fixture, 'hang-once', state],
        cwd: directory,
        env: process.env,
        captureCommand: capture,
        ...bounds,
      })
    ).rejects.toThrow('cleanup could not be confirmed; refusing retry')
    expect(captureCalls).toBe(1)
    expect(readFileSync(state, 'utf8')).toBe('1')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('cancellation reaps the process group, preserves stderr, and never retries', async () => {
  const directory = scratch()
  const state = join(directory, 'attempts')
  const ready = join(directory, 'ready')
  const controller = new AbortController()
  let captureCalls = 0
  const capture: CaptureCommand = async (command, args, options) => {
    captureCalls += 1
    return import('../ci/docker-pull-backoff.ts').then(({ captureCommand }) =>
      captureCommand(command, args, options as never)
    )
  }
  try {
    const running = runHutchCottontailPreflight({
      binary: process.execPath,
      args: [fixture, 'wait-for-signal', state, ready],
      cwd: directory,
      env: process.env,
      signal: controller.signal,
      captureCommand: capture,
      ...unhurried,
      // The fixture has to run its SIGTERM handler before SIGKILL lands. The shared 50ms grace is
      // shorter than a loaded CI runner takes to schedule it, and a SIGKILLed fixture never writes
      // the message this test checks. The stubborn child ignores SIGTERM, so this grace is waited
      // in full: keep it near the production default, not longer.
      terminationGraceMs: 1_000,
      writeStderr: (chunk: string) => stderr.push(chunk),
    })
    await waitForFile(ready)
    controller.abort(new Error('fixture cancellation'))
    await expect(running).rejects.toThrow('fixture cancellation')
    expect(captureCalls).toBe(1)
    expect(readFileSync(state, 'utf8')).toBe('1')
    expect(stderr.join('')).toContain('fixture received termination')
  } finally {
    controller.abort()
    await Bun.sleep(20)
    rmSync(directory, { recursive: true, force: true })
  }
})

test('paired resolution rejects unsupported platforms and release versions', async () => {
  await expect(
    resolvePairedHutch({
      resolver: pairedResolver(),
      environment: pairedEnvironment(),
      platform: 'darwin',
      arch: 'x64',
    })
  ).rejects.toThrow('Cottontail preflight requires native Linux x64 or ARM64')
  await expect(
    resolvePairedHutch({
      resolver: pairedResolver({ ELECTROBUN_VERSION: '2.0.4' }),
      environment: pairedEnvironment(),
      platform: 'linux',
      arch: 'x64',
    })
  ).rejects.toThrow('Release requires Electrobun 2.0.5')
  await expect(
    resolvePairedHutch({
      resolver: pairedResolver({ PAIRED_HUTCH_VERSION: '0.28.1' }),
      environment: pairedEnvironment(),
      platform: 'linux',
      arch: 'x64',
    })
  ).rejects.toThrow('Release requires paired Hutch 0.28.2')
})

test('paired resolution rejects noncanonical artifact hosts and binary overrides', async () => {
  await expect(
    resolvePairedHutch({
      resolver: pairedResolver(),
      environment: pairedEnvironment({ DASH_ARTIFACTS_BASE_URL: 'https://example.invalid' }),
      platform: 'linux',
      arch: 'x64',
    })
  ).rejects.toThrow(
    `Cottontail preflight requires the canonical artifact host ${canonicalArtifactsBaseUrl}`
  )
  await expect(
    resolvePairedHutch({
      resolver: pairedResolver(),
      environment: pairedEnvironment({ ELECTROBUN_HUTCH_BINARY: '/tmp/unverified-hutch' }),
      platform: 'linux',
      arch: 'x64',
    })
  ).rejects.toThrow('Cottontail preflight rejects ELECTROBUN_HUTCH_BINARY overrides')
})

test('paired resolution requires an absolute run-owned Hutch home', async () => {
  for (const environment of [
    pairedEnvironment({ HUTCH_HOME: '' }),
    pairedEnvironment({ HUTCH_HOME: 'relative/cache' }),
  ]) {
    await expect(
      resolvePairedHutch({
        resolver: pairedResolver(),
        environment,
        platform: 'linux',
        arch: 'x64',
      })
    ).rejects.toThrow('Cottontail preflight requires a run-owned absolute HUTCH_HOME')
  }
  await expect(
    resolvePairedHutch({
      resolver: pairedResolver(),
      environment: pairedEnvironment({ ELECTROBUN_RELEASES_BASE_URL: '' }),
      platform: 'linux',
      arch: 'x64',
    })
  ).resolves.toMatchObject({
    binary: '/runner/adea-hutch-owned/npm/electrobun/2.0.5/linux-x64/bin/hutch',
  })
})

test('paired resolution rejects cache paths and Hutch versions that do not match the pinned release', async () => {
  await expect(
    resolvePairedHutch({
      resolver: pairedResolver({
        resolveHutchBinary: async () => '/runner/other-cache/bin/hutch',
      }),
      environment: pairedEnvironment(),
      platform: 'linux',
      arch: 'x64',
    })
  ).rejects.toThrow('Electrobun did not resolve the verified paired Hutch cache executable')
  await expect(
    resolvePairedHutch({
      resolver: pairedResolver({ hutchBinaryVersion: () => '0.28.1' }),
      environment: pairedEnvironment(),
      platform: 'linux',
      arch: 'x64',
    })
  ).rejects.toThrow('Resolved Hutch 0.28.1; expected 0.28.2')
  await expect(
    resolvePairedHutch({
      resolver: pairedResolver({ hutchBinaryVersion: () => undefined }),
      environment: pairedEnvironment(),
      platform: 'linux',
      arch: 'x64',
    })
  ).rejects.toThrow('Resolved Hutch unknown; expected 0.28.2')
})

test('resolveHutchForProcess loads the paired resolver from the project and emits its cache path', async () => {
  const directory = scratch()
  const environment = resolverProject(directory, 'success', join(directory, 'attempts'))
  const output: string[] = []
  try {
    const result = await resolveHutchForProcess({
      cwd: directory,
      environment,
      platform: 'linux',
      arch: 'x64',
      writeStdout: (chunk) => output.push(chunk),
    })
    const expectedBinary = join(environment.HUTCH_HOME, 'npm/electrobun/2.0.5/linux-x64/bin/hutch')
    expect(result.binary).toBe(expectedBinary)
    expect(output).toEqual([`ADEA_HUTCH_BINARY=${expectedBinary}\n`])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('resolveHutchForProcess rejects wrong platforms, invalid owned homes, and paths outside the run cache', async () => {
  const directory = scratch()
  const environment = ownedEnvironment(directory)
  try {
    await expect(
      resolveHutchForProcess({
        cwd: directory,
        environment,
        platform: 'win32',
        arch: 'x64',
        resolver: pairedResolver(),
      })
    ).rejects.toThrow('Cottontail preflight requires native Linux x64 or ARM64')
    await expect(
      resolveHutchForProcess({
        cwd: directory,
        environment,
        platform: 'linux',
        arch: 'arm64',
        resolver: pairedResolver(),
      })
    ).rejects.toThrow('Resolved Hutch executable is outside the run-owned paired cache')
    await expect(
      resolveHutchForProcess({
        cwd: directory,
        environment: { HUTCH_HOME: environment.HUTCH_HOME },
        platform: 'linux',
        arch: 'x64',
        resolver: pairedResolver(),
      })
    ).rejects.toThrow('RUNNER_TEMP and run-owned HUTCH_HOME must be absolute paths')
    await expect(
      resolveHutchForProcess({
        cwd: directory,
        environment: { RUNNER_TEMP: 'relative/temp', HUTCH_HOME: environment.HUTCH_HOME },
        platform: 'linux',
        arch: 'x64',
        resolver: pairedResolver(),
      })
    ).rejects.toThrow('RUNNER_TEMP and run-owned HUTCH_HOME must be absolute paths')
    const outsideResolver = pairedResolver({
      downloadedHutchRoot: () => join(directory, 'outside'),
      resolveHutchBinary: async () => join(directory, 'outside', 'bin', 'hutch'),
    })
    await expect(
      resolveHutchForProcess({
        cwd: directory,
        environment,
        platform: 'linux',
        arch: 'x64',
        resolver: outsideResolver,
      })
    ).rejects.toThrow('Resolved Hutch executable is outside the run-owned paired cache')
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('resolveHutchForProcess rejects a Hutch home that equals RUNNER_TEMP or is not a directory', async () => {
  const directory = scratch()
  const runnerTemp = join(directory, 'runner-temp')
  mkdirSync(runnerTemp)
  const resolver = pairedResolver()
  try {
    await expect(
      resolveHutchForProcess({
        cwd: directory,
        environment: {
          RUNNER_TEMP: runnerTemp,
          HUTCH_HOME: runnerTemp,
        },
        platform: 'linux',
        arch: 'x64',
        resolver,
      })
    ).rejects.toThrow('HUTCH_HOME must be an existing run-owned child directory of RUNNER_TEMP')
    const fileHome = join(runnerTemp, 'hutch-home')
    writeFileSync(fileHome, 'not a directory')
    await expect(
      resolveHutchForProcess({
        cwd: directory,
        environment: {
          RUNNER_TEMP: runnerTemp,
          HUTCH_HOME: fileHome,
        },
        platform: 'linux',
        arch: 'x64',
        resolver,
      })
    ).rejects.toThrow('HUTCH_HOME must be an existing run-owned child directory of RUNNER_TEMP')
    const outsideHome = join(directory, 'outside-hutch-home')
    mkdirSync(outsideHome)
    for (const hutchHome of [directory, outsideHome]) {
      await expect(
        resolveHutchForProcess({
          cwd: directory,
          environment: { RUNNER_TEMP: runnerTemp, HUTCH_HOME: hutchHome },
          platform: 'linux',
          arch: 'x64',
          resolver,
        })
      ).rejects.toThrow('HUTCH_HOME must be an existing run-owned child directory of RUNNER_TEMP')
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('paired resolver rejects missing, multiple, and non-absolute path markers', async () => {
  const shared = {
    resolverCommand: process.execPath,
    resolverArgs: [],
    cwd: process.cwd(),
    env: process.env,
    writeStdout: () => {},
  }
  await expect(
    runPairedHutchResolution({ ...shared, captureCommand: captureWithOutput('ordinary output\n') })
  ).rejects.toThrow('Paired Hutch resolver did not return exactly one executable path')
  await expect(
    runPairedHutchResolution({
      ...shared,
      captureCommand: captureWithOutput('ADEA_HUTCH_BINARY=/one\nADEA_HUTCH_BINARY=/two\n'),
    })
  ).rejects.toThrow('Paired Hutch resolver did not return exactly one executable path')
  await expect(
    runPairedHutchResolution({
      ...shared,
      captureCommand: captureWithOutput('ADEA_HUTCH_BINARY=relative/hutch\n'),
    })
  ).rejects.toThrow('Paired Hutch resolver returned a non-absolute executable path')
})

test('owned Hutch command reports an unconfirmed group exit and signal termination', async () => {
  const baseResult = {
    stdout: '',
    stderr: '',
    error: undefined,
    cancelled: false,
    timedOut: false,
    reaped: true,
    groupExited: false,
  }
  await expect(
    runHutchCottontailPreflight({
      binary: process.execPath,
      captureCommand: async () => ({ ...baseResult, status: 0, signal: null }),
    })
  ).rejects.toThrow('Pinned Hutch Cottontail preflight process group exit could not be confirmed')
  await expect(
    runHutchCottontailPreflight({
      binary: process.execPath,
      captureCommand: async () => ({
        ...baseResult,
        groupExited: true,
        status: null,
        signal: 'SIGTERM',
      }),
    })
  ).rejects.toThrow('Pinned Hutch Cottontail preflight failed with signal SIGTERM')
  await expect(
    runHutchCottontailPreflight({
      binary: process.execPath,
      captureCommand: async () => ({
        ...baseResult,
        groupExited: true,
        status: null,
        signal: null,
      }),
    })
  ).rejects.toThrow('Pinned Hutch Cottontail preflight failed with signal unknown')
})

test('runCottontailPreflight validates hosts, resolves only within the run cache, and cleans listeners', async () => {
  const directory = scratch()
  const environment = ownedEnvironment(directory)
  const signals = new EventEmitter()
  const log: string[] = []
  const resolution = {
    binary: join(environment.HUTCH_HOME, 'npm/electrobun/2.0.5/linux-x64/bin/hutch'),
    attempts: 1,
  }
  const resolveHutch = async () => resolution
  const runPreflight = async ({
    binary,
    signal,
  }: {
    binary: string
    signal?: AbortSignal
  }): Promise<{ attempts: number; status: 0 }> => {
    expect(binary).toBe(resolution.binary)
    expect(signal?.aborted).toBe(false)
    return { attempts: 1, status: 0 }
  }
  try {
    await expect(
      runCottontailPreflight({
        cwd: directory,
        environment,
        platform: 'linux',
        arch: 'x64',
        signalSource: signals,
        resolveHutch,
        runPreflight,
        writeLog: (message: string) => log.push(message),
      })
    ).resolves.toEqual({ attempts: 1, status: 0 })
    expect(log).toEqual([
      'Pinned Cottontail 0.5.0 is available in the verified Hutch release store.',
    ])
    expect(signals.listenerCount('SIGINT')).toBe(0)
    expect(signals.listenerCount('SIGTERM')).toBe(0)
    await expect(
      runCottontailPreflight({
        environment,
        platform: 'darwin',
        arch: 'x64',
        signalSource: signals,
        resolveHutch,
        runPreflight,
        writeLog: () => {},
      })
    ).rejects.toThrow('Cottontail preflight requires native Linux x64 or ARM64')
    await expect(
      runCottontailPreflight({
        environment,
        platform: 'linux',
        arch: 'arm64',
        signalSource: signals,
        resolveHutch,
        runPreflight,
        writeLog: () => {},
      })
    ).rejects.toThrow('Paired Hutch resolution returned a path outside the run-owned cache')
    await expect(
      runCottontailPreflight({
        environment: { ...environment, DASH_ARTIFACTS_BASE_URL: 'https://invalid.example' },
        platform: 'linux',
        arch: 'x64',
        signalSource: signals,
        resolveHutch,
        runPreflight,
        writeLog: () => {},
      })
    ).rejects.toThrow(`Expected canonical artifact host ${canonicalArtifactsBaseUrl}`)
    await expect(
      runCottontailPreflight({
        environment: { ...environment, ELECTROBUN_RELEASES_BASE_URL: 'https://invalid.example' },
        platform: 'linux',
        arch: 'x64',
        signalSource: signals,
        resolveHutch,
        runPreflight,
        writeLog: () => {},
      })
    ).rejects.toThrow(`Expected trusted Electrobun releases source ${canonicalReleasesBaseUrl}`)
    await expect(
      runCottontailPreflight({
        environment,
        platform: 'linux',
        arch: 'x64',
        signalSource: signals,
        resolveHutch: async () => ({ binary: '/outside/hutch', attempts: 1 }),
        runPreflight,
        writeLog: () => {},
      })
    ).rejects.toThrow('Paired Hutch resolution returned a path outside the run-owned cache')
    expect(signals.listenerCount('SIGINT')).toBe(0)
    expect(signals.listenerCount('SIGTERM')).toBe(0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('runCottontailPreflight aborts only once and removes signal listeners after cancellation', async () => {
  const directory = scratch()
  const environment = ownedEnvironment(directory)
  const signals = new EventEmitter()
  try {
    await expect(
      runCottontailPreflight({
        environment,
        platform: 'linux',
        arch: 'x64',
        signalSource: signals,
        resolveHutch: async ({ signal }: { signal?: AbortSignal }) => {
          signals.emit('SIGINT')
          signals.emit('SIGTERM')
          throw signal?.reason
        },
        writeLog: () => {},
      })
    ).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Cottontail preflight cancelled by SIGINT',
    })
    expect(signals.listenerCount('SIGINT')).toBe(0)
    expect(signals.listenerCount('SIGTERM')).toBe(0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('runCottontailPreflight removes listeners when Hutch preflight fails', async () => {
  const directory = scratch()
  const environment = ownedEnvironment(directory)
  const signals = new EventEmitter()
  const binary = join(environment.HUTCH_HOME, 'npm/electrobun/2.0.5/linux-x64/bin/hutch')
  try {
    await expect(
      runCottontailPreflight({
        environment,
        platform: 'linux',
        arch: 'x64',
        signalSource: signals,
        resolveHutch: async () => ({ binary, attempts: 1 }),
        runPreflight: async () => {
          throw new Error('fixture Hutch failure')
        },
        writeLog: () => {},
      })
    ).rejects.toThrow('fixture Hutch failure')
    expect(signals.listenerCount('SIGINT')).toBe(0)
    expect(signals.listenerCount('SIGTERM')).toBe(0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('CLI selects resolver or preflight mode and maps errors to process exit codes', async () => {
  const calls: string[] = []
  await runCottontailPreflightCli({
    argv: ['bun', 'hutch-cottontail-preflight.ts', '--resolve-paired-hutch'],
    resolveHutch: async () => {
      calls.push('resolver')
    },
    runPreflight: async () => {
      calls.push('preflight')
    },
  })
  await runCottontailPreflightCli({
    argv: ['bun', 'hutch-cottontail-preflight.ts'],
    resolveHutch: async () => {
      calls.push('resolver')
    },
    runPreflight: async () => {
      calls.push('preflight')
    },
  })
  const errors: string[] = []
  const exitCodes: number[] = []
  await runCottontailPreflightCli({
    argv: ['bun', 'hutch-cottontail-preflight.ts'],
    runPreflight: async () => {
      throw preflightCancellationError('SIGTERM')
    },
    writeError: (message: string) => errors.push(message),
    setExitCode: (code: number) => exitCodes.push(code),
  })
  await runCottontailPreflightCli({
    argv: ['bun', 'hutch-cottontail-preflight.ts'],
    runPreflight: async () => {
      return Promise.reject({ toString: () => 'fixture non-Error failure' })
    },
    writeError: (message: string) => errors.push(message),
    setExitCode: (code: number) => exitCodes.push(code),
  })
  expect(calls).toEqual(['resolver', 'preflight'])
  expect(errors).toEqual(['Cottontail preflight cancelled by SIGTERM', 'fixture non-Error failure'])
  expect(exitCodes).toEqual([130, 1])
})

test('CLI entrypoint dispatches only when invoked as this module', async () => {
  const modulePath = fileURLToPath(new URL('./hutch-cottontail-preflight.ts', import.meta.url))
  const received: (readonly string[])[] = []
  // The entrypoint seam may be called without options; these calls always name the argv.
  const run = async ({ argv = [] }: Parameters<typeof runCottontailPreflightCli>[0] = {}) => {
    received.push(argv)
  }
  await runIfEntrypoint({ argv: ['bun', '/tmp/another-script.mjs'], run })
  await runIfEntrypoint({ argv: ['bun', modulePath, '--resolve-paired-hutch'], run })
  expect(received).toEqual([['bun', modulePath, '--resolve-paired-hutch']])
})

test('default process entrypoints enforce supported native Linux and map failure to exit 1', async () => {
  const previousRunnerTemp = process.env.RUNNER_TEMP
  const previousHutchHome = process.env.HUTCH_HOME
  delete process.env.RUNNER_TEMP
  delete process.env.HUTCH_HOME
  const processError =
    process.platform === 'linux' && (process.arch === 'x64' || process.arch === 'arm64')
      ? 'RUNNER_TEMP and run-owned HUTCH_HOME must be absolute paths'
      : 'Cottontail preflight requires native Linux x64 or ARM64'
  const previousExitCode = process.exitCode
  const errors: string[] = []
  const exitCodes: number[] = []
  const writeError = console.error
  console.error = (message) => errors.push(String(message))
  try {
    await expect(resolveHutchForProcess()).rejects.toThrow(processError)
    await expect(runCottontailPreflight()).rejects.toThrow(processError)
    await runCottontailPreflightCli()
    expect(errors).toEqual([processError])
    expect(process.exitCode).toBe(1)
    await runCottontailPreflightCli({
      argv: ['bun', 'hutch-cottontail-preflight.ts', '--resolve-paired-hutch'],
      writeError: (message: string) => errors.push(message),
      setExitCode: (code: number) => exitCodes.push(code),
    })
    expect(errors).toEqual([processError, processError])
    expect(exitCodes).toEqual([1])
  } finally {
    console.error = writeError
    // Bun leaves a set exit code unchanged when assigned undefined.
    process.exitCode = previousExitCode ?? 0
    if (previousRunnerTemp === undefined) delete process.env.RUNNER_TEMP
    else process.env.RUNNER_TEMP = previousRunnerTemp
    if (previousHutchHome === undefined) delete process.env.HUTCH_HOME
    else process.env.HUTCH_HOME = previousHutchHome
  }
})

test('ARM64 uses only the pinned native Hutch slot through both preflight checks', async () => {
  const directory = scratch()
  const environment = ownedEnvironment(directory)
  const root = join(environment.HUTCH_HOME, 'npm/electrobun/2.0.5/linux-arm64')
  const armBinary = join(root, 'bin', 'hutch')
  const signals = new EventEmitter()
  try {
    const resolved = await resolveHutchForProcess({
      cwd: directory,
      environment,
      platform: 'linux',
      arch: 'arm64',
      resolver: pairedResolver({
        downloadedHutchRoot: (_env: unknown, platform: string, _home: string, target: string) => {
          expect(platform).toBe('linux')
          expect(target).toBe('linux-arm64')
          return root
        },
        resolveHutchBinary: async ({ arch }: { arch: string }) => {
          expect(arch).toBe('arm64')
          return armBinary
        },
      }),
      writeStdout: (line) => expect(line).toBe(`ADEA_HUTCH_BINARY=${armBinary}\n`),
    })
    const result = await runCottontailPreflight({
      cwd: directory,
      environment,
      platform: 'linux',
      arch: 'arm64',
      signalSource: signals,
      resolveHutch: async () => resolved,
      runPreflight: async ({ binary }: { binary: string }) => {
        expect(binary).toBe(armBinary)
        return { attempts: 1, status: 0 as const }
      },
      writeLog: () => {},
    })
    expect(result.status).toBe(0)
    expect(signals.listenerCount('SIGINT')).toBe(0)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})
