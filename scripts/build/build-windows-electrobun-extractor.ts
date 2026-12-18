import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { link, mkdtemp, open, rm } from 'node:fs/promises'
import { Effect } from 'effect'
import {
  HostOperationFailure,
  hostNative,
  hostSync,
  runHostEffect,
  runHostMain,
} from '../tooling/host-effect.ts'
import { checkedHostCommandEffect } from '../tooling/host-command.ts'
import { scopedHostReader, scopedHostResponse } from '../tooling/host-http.ts'
import { spawnSync } from 'node:child_process'
import { performance } from 'node:perf_hooks'

export const ELECTROBUN_VERSION = '2.0.5'
export const ELECTROBUN_SOURCE_COMMIT = 'd06abc9edf0b4e55116129cabbfe17bf89e11791'
// The Zig release Electrobun 2.0.5 builds with (its src/shared/build-dependencies.ts),
// with the archive's SHA-256 and size from ziglang.org's download index.
export const ZIG_VERSION = '0.17.0'
// Zig builds for the build runner's own CPU unless told otherwise, and some hosted
// Windows runners have AVX-512 while others do not. A native build then dies with
// STATUS_ILLEGAL_INSTRUCTION (exit 29) on the qualifying runner, so every Windows
// binary targets a fixed baseline instead.
export const ZIG_WINDOWS_TARGET = ['-Dtarget=x86_64-windows-gnu', '-Dcpu=x86_64_v2']
const ZIG_WINDOWS_X64_FILE = 'zig-x86_64-windows-0.17.0.zip'
const ZIG_WINDOWS_X64_SHA256 = 'b5663f69581dcf391293fbf16c06cb80d81d806545ce618b4d0bab7f0eb8c428'
const ZIG_WINDOWS_X64_SIZE = 100_268_137

const ELECTROBUN_SOURCE_URL = 'https://github.com/blackboardsh/electrobun.git'

// ziglang.org throttles CI traffic: GitHub's Windows runner fetched the 100 MB archive at about
// 90 KB/s (18.6 min for v0.164.1), and the Zig project asks automated downloads to use the
// community mirrors it lists in https://ziglang.org/download/community-mirrors.txt. The archive
// is pinned by size and SHA-256, so a mirror can only serve ziglang.org's exact bytes. The same
// list is in @adea-ai/app-framework-release-tools (zigArchiveSources) for the Setup.exe stage.
export const ZIG_COMMUNITY_MIRRORS = [
  'https://pkg.hexops.org/zig',
  'https://zig.linus.dev/zig',
  'https://zig.squirl.dev',
  'https://zig.mirror.mschae23.de/zig',
  'https://ziglang.freetls.fastly.net',
  'https://zig.tilok.dev',
  'https://zig-mirror.tsimnet.eu/zig',
  'https://pkg.earth/zig',
  'https://fs.liujiacai.net/zigbuilds',
  'https://zig.chainsafe.dev',
  'https://zig.savalione.com',
  'https://zig.bcr.ist',
  'https://zig.vortan.dev/zig',
  'https://pkg.alexrp.com/zig',
] as const
const ZIG_MIRROR_ATTEMPTS = 4
const ZIG_MIRROR_TIMEOUT_MS = 6 * 60_000
const ZIG_OFFICIAL_TIMEOUT_MS = 25 * 60_000

export interface ZigSource {
  readonly url: string
  readonly host: string
  readonly timeoutMs: number
}

/** A few mirrors from a random start (Zig asks clients to spread load), then ziglang.org last. */
export function zigArchiveSources(random: () => number = Math.random): readonly ZigSource[] {
  const count = ZIG_COMMUNITY_MIRRORS.length
  const start = Math.min(count - 1, Math.floor(random() * count))
  const mirrors = Array.from({ length: Math.min(ZIG_MIRROR_ATTEMPTS, count) }, (_, index) => {
    const url = `${ZIG_COMMUNITY_MIRRORS[(start + index) % count]}/${ZIG_WINDOWS_X64_FILE}?source=adea-release`
    return { url, host: new URL(url).hostname, timeoutMs: ZIG_MIRROR_TIMEOUT_MS }
  })
  return [
    ...mirrors,
    {
      url: `https://ziglang.org/download/${ZIG_VERSION}/${ZIG_WINDOWS_X64_FILE}`,
      host: 'ziglang.org',
      timeoutMs: ZIG_OFFICIAL_TIMEOUT_MS,
    },
  ]
}

/** The part of `native-devkit.json` this build reads. */
export interface WindowsDevkitManifest {
  readonly schemaVersion?: unknown
  readonly product?: { readonly name?: unknown; readonly version?: unknown } | null
  readonly target?: { readonly os?: unknown; readonly arch?: unknown } | null
  readonly layout?: { readonly runtime?: { readonly extractor?: unknown } | null } | null
}

/** What one spawned command reported, as this builder reads it. */
export type ExtractorCommandResult = {
  status: number | null
  stdout?: string
  stderr?: string
  error?: Error
}

/** What every command is run with: captured or inherited output, bounded. */
export type ExtractorSpawnOptions = {
  cwd?: string
  env?: NodeJS.ProcessEnv
  encoding: 'utf8'
  maxBuffer: number
  stdio: 'inherit' | ['ignore', 'pipe', 'pipe']
}

/** Runs one command. The default is `spawnSync`. */
export type ExtractorSpawn = (
  command: string,
  args: string[],
  options: ExtractorSpawnOptions
) => ExtractorCommandResult

/** The options `run` takes; `capture` decides whether the output is read or inherited. */
export type RunOptions = {
  cwd?: string
  env?: NodeJS.ProcessEnv
  capture?: boolean
  spawnProcess?: ExtractorSpawn
}

/** Runs one command and returns its captured stdout, or `''` when it was inherited. */
export type RunCommand = (command: string, args: string[], options?: RunOptions) => string

/** What a pinned download answer must carry. */
export type PinnedDownloadAnswer = {
  ok: boolean
  body: ReadableStream<Uint8Array> | null
  url: string
}

/** The `fetch` this download uses; a test answers with the three fields it reads. */
export type PinnedDownloadFetch = (
  url: string,
  init: { redirect: 'follow'; signal: AbortSignal }
) => Promise<PinnedDownloadAnswer>

/** A patched core's identity, as the installer records it. */
export interface PatchedExtractorIdentity {
  readonly extractorName: string
  readonly officialSha256Before: string
  readonly builtSha256: string
}

/** Everything `buildPatchedWindowsInstaller` takes; every default is the production one. */
export interface PatchedInstallerOptions {
  signal?: AbortSignal
  repositoryRoot?: string
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  arch?: string
  runCommand?: RunCommand
  fetchImpl?: PinnedDownloadFetch
  zigArchiveSize?: number
  zigArchiveSha256?: string
  now?: () => number
  logStage?: (message: string) => void
}

export function validateWindowsDevkitManifest(manifest: WindowsDevkitManifest): string {
  const extractor = manifest?.layout?.runtime?.extractor
  if (
    manifest?.schemaVersion !== 1 ||
    manifest?.product?.name !== 'electrobun' ||
    manifest?.product?.version !== ELECTROBUN_VERSION ||
    manifest?.target?.os !== 'win' ||
    manifest?.target?.arch !== 'x64' ||
    extractor !== 'extractor.exe'
  ) {
    throw new Error('Hutch core does not match the pinned Electrobun 2.0.5 Windows x64 devkit')
  }
  return extractor
}

export function assertWindowsX64GuiExecutable(bytes: unknown): void {
  if (!Buffer.isBuffer(bytes) || bytes.length < 0x100 || bytes.toString('ascii', 0, 2) !== 'MZ') {
    throw new Error('Patched Electrobun extractor is not a valid PE executable')
  }
  const peOffset = bytes.readUInt32LE(0x3c)
  if (
    peOffset < 0x40 ||
    peOffset + 0x5e > bytes.length ||
    bytes.toString('ascii', peOffset, peOffset + 4) !== 'PE\0\0'
  ) {
    throw new Error('Patched Electrobun extractor has an invalid PE header')
  }
  if (bytes.readUInt16LE(peOffset + 4) !== 0x8664) {
    throw new Error('Patched Electrobun extractor is not Windows x64')
  }
  const optionalHeaderOffset = peOffset + 24
  if (bytes.readUInt16LE(optionalHeaderOffset) !== 0x20b) {
    throw new Error('Patched Electrobun extractor does not use the PE32+ format')
  }
  if (bytes.readUInt16LE(optionalHeaderOffset + 68) !== 2) {
    throw new Error('Patched Electrobun extractor must retain the Windows GUI subsystem')
  }
}

export function sha256FileEffect(path: string) {
  return Effect.acquireUseRelease(
    hostNative(() => open(path, 'r')),
    (file) =>
      Effect.gen(function* () {
        const hash = createHash('sha256')
        const buffer = Buffer.alloc(64 * 1024)
        for (;;) {
          const { bytesRead } = yield* hostNative(() => file.read(buffer, 0, buffer.length, null))
          if (!bytesRead) break
          hash.update(buffer.subarray(0, bytesRead))
        }
        return hash.digest('hex')
      }),
    (file) => Effect.promise(() => file.close())
  )
}
export const sha256File = (path: string, signal?: AbortSignal): Promise<string> =>
  runHostEffect(sha256FileEffect(path), signal)

/** The errno a failed system call carries, when it carries one. */
function errnoCode(error: unknown): unknown {
  return typeof error === 'object' && error !== null && 'code' in error
    ? (error as { code?: unknown }).code
    : undefined
}

function hardlinkOrCopy(source: string, destination: string): void {
  try {
    linkSync(source, destination)
  } catch (error) {
    if (!['EACCES', 'EMLINK', 'EPERM', 'EXDEV', 'ENOTSUP'].includes(errnoCode(error) as string)) {
      throw error
    }
    copyFileSync(source, destination)
  }
}

function copyDirectoryWithHardlinksEffect(
  source: string,
  destination: string
): Effect.Effect<void, HostOperationFailure> {
  return Effect.gen(function* () {
    const entries = yield* hostSync(() => readdirSync(source, { withFileTypes: true }))
    yield* Effect.forEach(
      entries,
      (entry) =>
        Effect.gen(function* () {
          const sourcePath = join(source, entry.name)
          const destinationPath = join(destination, entry.name)
          const info = yield* hostSync(() => lstatSync(sourcePath))
          if (info.isSymbolicLink())
            return yield* Effect.fail(
              new HostOperationFailure(new Error('Electrobun core must not contain symbolic links'))
            )
          if (info.isDirectory()) {
            yield* hostSync(() => mkdirSync(destinationPath))
            yield* copyDirectoryWithHardlinksEffect(sourcePath, destinationPath)
          } else if (info.isFile())
            yield* hostSync(() => hardlinkOrCopy(sourcePath, destinationPath))
          else
            return yield* Effect.fail(
              new HostOperationFailure(
                new Error('Electrobun core contains an unsupported filesystem object')
              )
            )
        }),
      { discard: true }
    )
  })
}
interface InstallExtractorOptions {
  officialCoreRoot: string
  patchedCoreRoot: string
  builtExtractor: string
  signal?: AbortSignal
}
export function installPatchedExtractorEffect({
  officialCoreRoot,
  patchedCoreRoot,
  builtExtractor,
}: InstallExtractorOptions): Effect.Effect<PatchedExtractorIdentity, HostOperationFailure> {
  return Effect.scoped(
    Effect.gen(function* () {
      const manifest = yield* hostSync(
        () =>
          JSON.parse(
            readFileSync(join(officialCoreRoot, 'native-devkit.json'), 'utf8')
          ) as WindowsDevkitManifest
      )
      const extractorName = yield* hostSync(() => validateWindowsDevkitManifest(manifest))
      const officialExtractor = join(officialCoreRoot, extractorName)
      const patchedExtractor = join(patchedCoreRoot, extractorName)
      yield* hostSync(() => {
        if (!lstatSync(officialExtractor).isFile())
          throw new Error('Pinned Electrobun core extractor is missing')
      })
      const builtBytes = yield* hostSync(() => readFileSync(builtExtractor))
      yield* hostSync(() => assertWindowsX64GuiExecutable(builtBytes))
      const officialSha256Before = yield* sha256FileEffect(officialExtractor)
      const builtSha256 = createHash('sha256').update(builtBytes).digest('hex')
      const owner = yield* Effect.acquireRelease(
        hostSync(() => {
          if (existsSync(patchedCoreRoot))
            throw new Error('Patched Electrobun core destination already exists')
          mkdirSync(dirname(patchedCoreRoot), { recursive: true })
          mkdirSync(patchedCoreRoot)
          return { complete: false }
        }),
        (owned) =>
          Effect.sync(() => {
            if (!owned.complete) rmSync(patchedCoreRoot, { recursive: true, force: true })
          })
      )
      yield* copyDirectoryWithHardlinksEffect(officialCoreRoot, patchedCoreRoot)
      yield* hostSync(() => {
        unlinkSync(patchedExtractor)
        copyFileSync(builtExtractor, patchedExtractor)
      })
      if ((yield* sha256FileEffect(officialExtractor)) !== officialSha256Before)
        return yield* Effect.fail(
          new HostOperationFailure(
            new Error(
              'Building the patched core modified Hutch’s official cached Electrobun extractor'
            )
          )
        )
      if ((yield* sha256FileEffect(patchedExtractor)) !== builtSha256)
        return yield* Effect.fail(
          new HostOperationFailure(
            new Error('Patched Electrobun core does not contain the built extractor bytes')
          )
        )
      owner.complete = true
      return { extractorName, officialSha256Before, builtSha256 }
    })
  )
}
export const installPatchedExtractor = (
  options: InstallExtractorOptions
): Promise<PatchedExtractorIdentity> =>
  runHostEffect(installPatchedExtractorEffect(options), options.signal)

export function run(
  command: string,
  args: string[],
  { cwd, env, capture = false, spawnProcess = spawnSync }: RunOptions = {}
): string {
  const result = spawnProcess(command, args, {
    cwd,
    env,
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit',
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const detail = result.stderr?.trim()
    throw new Error(`${command} exited with status ${result.status}${detail ? `: ${detail}` : ''}`)
  }
  return capture ? (result.stdout ?? '').trim() : ''
}

export interface PinnedZigOptions {
  fetchImpl?: PinnedDownloadFetch
  expectedSize?: number
  expectedSha256?: string
  signal?: AbortSignal
}
function downloadZigFromSourceEffect(
  archivePath: string,
  source: ZigSource,
  {
    fetchImpl = fetch,
    expectedSize = ZIG_WINDOWS_X64_SIZE,
    expectedSha256 = ZIG_WINDOWS_X64_SHA256,
  }: PinnedZigOptions
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const { response, abort } = yield* scopedHostResponse((signal) =>
        fetchImpl(source.url, { redirect: 'follow', signal })
      )
      const body = yield* hostSync(() => {
        if (!response.ok || !response.body)
          throw new Error(`Could not download pinned Zig ${ZIG_VERSION}`)
        if (new URL(response.url).hostname !== source.host)
          throw new Error(`Pinned Zig download redirected away from ${source.host}`)
        if (typeof response.body !== 'object' || !('getReader' in response.body))
          throw new Error('Pinned Zig download did not return a readable body')
        return response.body as ReadableStream<Uint8Array>
      })
      const reader = yield* scopedHostReader(body, abort)
      const directory = yield* Effect.acquireRelease(
        hostNative(() => mkdtemp(join(dirname(archivePath), '.zig-download-'))),
        (path) => Effect.promise(() => rm(path, { recursive: true, force: true }))
      )
      const temporary = join(directory, 'archive.zip')
      const file = yield* Effect.acquireRelease(
        hostNative(() => open(temporary, 'wx')),
        (owned) => Effect.promise(() => owned.close())
      )
      const hash = createHash('sha256')
      let size = 0
      for (;;) {
        const chunk = yield* Effect.tryPromise({
          try: () => reader.read(),
          catch: (error) => new HostOperationFailure(error),
        })
        if (chunk.done) break
        size += chunk.value.byteLength
        if (size > expectedSize)
          return yield* Effect.fail(
            new HostOperationFailure(new Error('Pinned Zig Windows archive has an unexpected size'))
          )
        hash.update(chunk.value)
        let offset = 0
        while (offset < chunk.value.byteLength) {
          const { bytesWritten } = yield* hostNative(() =>
            file.write(chunk.value, offset, chunk.value.byteLength - offset, null)
          )
          if (!bytesWritten)
            return yield* Effect.fail(
              new HostOperationFailure(new Error('Pinned Zig archive write made no progress'))
            )
          offset += bytesWritten
        }
      }
      if (size !== expectedSize)
        return yield* Effect.fail(
          new HostOperationFailure(new Error('Pinned Zig Windows archive has an unexpected size'))
        )
      if (hash.digest('hex') !== expectedSha256)
        return yield* Effect.fail(
          new HostOperationFailure(
            new Error('Pinned Zig Windows archive failed its official SHA-256 check')
          )
        )
      // Publish verified bytes exclusively; an existing caller-owned path survives.
      yield* Effect.uninterruptible(hostNative(() => link(temporary, archivePath)))
    })
  )
}

/**
 * Download the pinned Zig archive from the first source that delivers the verified bytes. A failed
 * source leaves nothing at `archivePath` (bytes are linked in only after they verify), a source
 * that takes longer than its bound is skipped, and interruption is never retried.
 */
export function downloadPinnedZigEffect(
  archivePath: string,
  options: PinnedZigOptions = {},
  sources: readonly ZigSource[] = zigArchiveSources()
) {
  return Effect.gen(function* () {
    const reasons: string[] = []
    for (const source of sources) {
      const result = yield* downloadZigFromSourceEffect(archivePath, source, options).pipe(
        Effect.timeoutOrElse({
          duration: source.timeoutMs,
          orElse: () =>
            Effect.fail(
              new HostOperationFailure(new Error(`Pinned Zig download timed out from ${source.host}`))
            ),
        }),
        Effect.map(() => true as const),
        Effect.catch((failure) =>
          Effect.sync(() => {
            const original = failure.original
            reasons.push(
              `${source.host}: ${original instanceof Error ? original.message : String(original)}`
            )
            return false as const
          })
        )
      )
      if (result) return
    }
    return yield* Effect.fail(
      new HostOperationFailure(
        new Error(`Pinned Zig download failed from every source (${reasons.join('; ')})`)
      )
    )
  })
}
export const downloadPinnedZig = (
  archivePath: string,
  options: PinnedZigOptions = {}
): Promise<void> => runHostEffect(downloadPinnedZigEffect(archivePath, options), options.signal)

type EffectCommand = (
  command: string,
  args: string[],
  options?: RunOptions
) => Effect.Effect<string, HostOperationFailure>
function ensurePinnedUpstreamEffect(sourceRoot: string, command: EffectCommand) {
  return Effect.gen(function* () {
    yield* command('git', ['init', sourceRoot])
    yield* command('git', ['-C', sourceRoot, 'remote', 'add', 'origin', ELECTROBUN_SOURCE_URL])
    yield* command('git', [
      '-C',
      sourceRoot,
      'fetch',
      '--depth=1',
      'origin',
      ELECTROBUN_SOURCE_COMMIT,
    ])
    yield* command('git', ['-C', sourceRoot, 'checkout', '--detach', 'FETCH_HEAD'])
    const actual = yield* command('git', ['-C', sourceRoot, 'rev-parse', 'HEAD'], { capture: true })
    if (actual !== ELECTROBUN_SOURCE_COMMIT)
      return yield* Effect.fail(
        new HostOperationFailure(
          new Error('Fetched Electrobun source does not match the pinned upstream commit')
        )
      )
  })
}

// Declared, dedicated GitLab Windows build hosts have no developer installation.
export const GITLAB_CI_WINDOWS_BUILD_HOSTS = ['adea-windows-11']

/**
 * The run-owned scratch root when this is a CI build host, else undefined.
 * GitHub Actions needs its run identity and RUNNER_TEMP. GitLab needs a declared
 * CI build host, pipeline ID and a real job-owned RUNNER_TEMP.
 */
export function disposableRunnerTemp(env: NodeJS.ProcessEnv): string | undefined {
  const runnerTemp = env.RUNNER_TEMP
  if (!runnerTemp) return undefined
  if (env.GITHUB_ACTIONS === 'true')
    return env.GITHUB_RUN_ID && env.GITHUB_RUN_ATTEMPT ? runnerTemp : undefined
  if (
    env.GITLAB_CI === 'true' &&
    /^[1-9]\d{0,19}$/.test(env.CI_PIPELINE_ID ?? '') &&
    GITLAB_CI_WINDOWS_BUILD_HOSTS.includes(env.ADEA_CI_BUILD_HOST ?? '') &&
    isAbsolute(runnerTemp) &&
    existsSync(runnerTemp) &&
    statSync(runnerTemp).isDirectory()
  )
    return runnerTemp
  return undefined
}

export function buildPatchedWindowsInstallerEffect({
  repositoryRoot = resolve(import.meta.dirname, '../..'),
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  runCommand,
  fetchImpl = fetch,
  zigArchiveSize = ZIG_WINDOWS_X64_SIZE,
  zigArchiveSha256 = ZIG_WINDOWS_X64_SHA256,
  now = () => performance.now(),
  logStage = (message: string) => console.log(message),
}: PatchedInstallerOptions = {}): Effect.Effect<void, HostOperationFailure> {
  return Effect.scoped(
    Effect.gen(function* () {
      if (platform !== 'win32' || arch !== 'x64')
        return yield* Effect.fail(
          new HostOperationFailure(
            new Error('The patched Electrobun installer build requires a native Windows x64 runner')
          )
        )
      const runnerTemp = yield* hostSync(() => disposableRunnerTemp(env))
      if (!runnerTemp)
        return yield* Effect.fail(
          new HostOperationFailure(
            new Error(
              'The patched Electrobun installer build requires a GitHub Actions runner or a declared GitLab CI build host'
            )
          )
        )
      const command: EffectCommand = runCommand
        ? (name, args, options) => hostSync(() => runCommand(name, args, options))
        : (name, args, options) =>
            checkedHostCommandEffect(name, args, {
              cwd: options?.cwd,
              env: options?.env,
              capture: options?.capture,
            })
      const bunExecutable = process.execPath
      const scratch = yield* Effect.acquireRelease(
        hostSync(() => mkdtempSync(join(runnerTemp, 'adea-electrobun-shortcut-'))),
        (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
      )
      const shellRoot = join(repositoryRoot, 'apps', 'desktop', 'shell')
      let stage: { name: string; startedAt: number } | undefined
      function finishStage() {
        if (stage)
          logStage(
            `Windows installer stage ${stage.name}: ${Math.round(now() - stage.startedAt)} ms`
          )
      }
      function startStage(name: string) {
        finishStage()
        stage = { name, startedAt: now() }
      }
      yield* Effect.gen(function* () {
        yield* hostSync(() => startStage('hutch-prepare'))
        const hutchHome = yield* Effect.acquireRelease(
          hostSync(() => mkdtempSync(join(runnerTemp, 'adea-hutch-'))),
          (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true }))
        )
        const childEnv = { ...env, HUTCH_HOME: hutchHome }
        yield* command(bunExecutable, ['x', '--bun', 'electrobun', 'prepare'], {
          cwd: shellRoot,
          env: childEnv,
        })

        yield* hostSync(() => startStage('source-and-patch'))
        const sourceRoot = join(scratch, 'electrobun-source')
        const archivePath = join(scratch, 'zig-windows-x64.zip')
        const zigRoot = join(scratch, 'zig-toolchain')
        yield* hostSync(() => mkdirSync(zigRoot))
        yield* ensurePinnedUpstreamEffect(sourceRoot, command)

        // The framework's command (linked by the desktop package) verifies the checkout,
        // the patch and every patched file against their pinned digests.
        yield* command(bunExecutable, ['x', 'adea-patch-electrobun-shortcuts', sourceRoot], {
          cwd: join(repositoryRoot, 'apps', 'desktop'),
          env: childEnv,
        })

        yield* hostSync(() => startStage('zig-download-and-verification'))
        yield* downloadPinnedZigEffect(archivePath, {
          fetchImpl,
          expectedSize: zigArchiveSize,
          expectedSha256: zigArchiveSha256,
        })
        yield* hostSync(() => startStage('zig-extraction-and-verification'))
        const systemRoot = env.SystemRoot ?? env.WINDIR
        if (!systemRoot)
          return yield* Effect.fail(
            new HostOperationFailure(new Error('Windows system directory is unavailable'))
          )
        const bsdtar = join(systemRoot, 'System32', 'tar.exe')
        if (!/^bsdtar\s/i.test(yield* command(bsdtar, ['--version'], { capture: true }))) {
          return yield* Effect.fail(
            new HostOperationFailure(
              new Error('Windows extractor build requires the qualified system bsdtar')
            )
          )
        }
        yield* command(bsdtar, ['-xf', archivePath, '-C', zigRoot])
        const zig = join(zigRoot, `zig-x86_64-windows-${ZIG_VERSION}`, 'zig.exe')
        if ((yield* command(zig, ['version'], { capture: true })) !== ZIG_VERSION) {
          return yield* Effect.fail(
            new HostOperationFailure(
              new Error('Downloaded Zig executable does not report the pinned version')
            )
          )
        }

        const extractorRoot = join(sourceRoot, 'package', 'src', 'extractor')
        const zigEnv = {
          ...childEnv,
          ZIG_LOCAL_CACHE_DIR: join(scratch, 'zig-local-cache'),
          ZIG_GLOBAL_CACHE_DIR: join(scratch, 'zig-global-cache'),
        }
        yield* hostSync(() => startStage('shortcut-helper'))
        const shortcutTestHelper = join(scratch, 'shortcut-test-helper.exe')
        yield* command(
          zig,
          [
            'cc',
            '-target',
            'x86_64-windows-gnu',
            '-mcpu=x86_64_v2',
            '-O2',
            '-municode',
            '-DELECTROBUN_WINDOWS_SHORTCUT_TESTING=1',
            '-Werror=incompatible-pointer-types',
            'windows_shortcut.c',
            'windows_shortcut_test_helper.c',
            '-lole32',
            '-o',
            shortcutTestHelper,
          ],
          { cwd: extractorRoot, env: zigEnv }
        )
        yield* hostSync(() => {
          if (!existsSync(shortcutTestHelper))
            throw new Error('Windows shortcut test helper was not built')
        })
        yield* hostSync(() => startStage('shortcut-tests'))
        yield* command(zig, ['build', 'test', '-Doptimize=ReleaseFast', ...ZIG_WINDOWS_TARGET], {
          cwd: extractorRoot,
          env: { ...zigEnv, ELECTROBUN_WINDOWS_SHORTCUT_TEST_HELPER: shortcutTestHelper },
        })
        yield* hostSync(() => startStage('extractor-build'))
        yield* command(zig, ['build', '-Doptimize=ReleaseFast', ...ZIG_WINDOWS_TARGET], {
          cwd: extractorRoot,
          env: zigEnv,
        })
        const builtExtractor = join(extractorRoot, 'zig-out', 'bin', 'extractor.exe')
        yield* hostSync(() => assertWindowsX64GuiExecutable(readFileSync(builtExtractor)))

        yield* hostSync(() => startStage('patched-core'))
        const officialCoreRoot = join(
          hutchHome,
          'releases',
          'electrobun',
          ELECTROBUN_VERSION,
          'windows-x64'
        )
        const patchedCoreRoot = join(scratch, 'patched-electrobun-core')
        const patchedIdentity = yield* installPatchedExtractorEffect({
          officialCoreRoot,
          patchedCoreRoot,
          builtExtractor,
        })
        yield* hostSync(() => startStage('installer-package'))
        const buildEnv = { ...childEnv, HUTCH_ELECTROBUN_DEVKIT_ROOT: patchedCoreRoot }
        yield* command(bunExecutable, ['x', '--bun', 'electrobun', 'build', '--env=stable'], {
          cwd: shellRoot,
          env: buildEnv,
        })
        yield* hostSync(() => {
          if (!existsSync(join(shellRoot, 'artifacts', 'win-x64-Adea-Setup.zip')))
            throw new Error('Patched Electrobun build did not produce the Windows installer ZIP')
        })
        console.log(
          `Built Electrobun ${ELECTROBUN_VERSION} source ${ELECTROBUN_SOURCE_COMMIT}; ` +
            `Zig ${ZIG_VERSION}; extractor SHA-256 ${patchedIdentity.builtSha256}`
        )
      }).pipe(Effect.ensuring(hostSync(finishStage).pipe(Effect.orDie)))
    })
  )
}
export const buildPatchedWindowsInstaller = (
  options: PatchedInstallerOptions = {}
): Promise<void> => runHostEffect(buildPatchedWindowsInstallerEffect(options), options.signal)
if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (process.platform === 'win32' && !process.versions.bun)
    throw new Error('Run the Windows Electrobun installer builder with the pinned Bun executable')
  await runHostMain(buildPatchedWindowsInstallerEffect())
}
