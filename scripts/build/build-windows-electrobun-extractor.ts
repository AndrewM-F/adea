import { createHash } from 'node:crypto'
import {
  copyFileSync,
  createReadStream,
  createWriteStream,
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
import { isAbsolute, join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pipeline } from 'node:stream/promises'
import { Readable } from 'node:stream'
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
const ZIG_WINDOWS_X64_URL = 'https://ziglang.org/download/0.17.0/zig-x86_64-windows-0.17.0.zip'
const ZIG_WINDOWS_X64_SHA256 = 'b5663f69581dcf391293fbf16c06cb80d81d806545ce618b4d0bab7f0eb8c428'
const ZIG_WINDOWS_X64_SIZE = 100_268_137

const ELECTROBUN_SOURCE_URL = 'https://github.com/blackboardsh/electrobun.git'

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
  body: unknown
  url: string
}

/** The `fetch` this download uses; a test answers with the three fields it reads. */
export type PinnedDownloadFetch = (
  url: string,
  init: { redirect: 'follow' }
) => Promise<PinnedDownloadAnswer>

/** A patched core's identity, as the installer records it. */
export interface PatchedExtractorIdentity {
  readonly extractorName: string
  readonly officialSha256Before: string
  readonly builtSha256: string
}

/** Everything `buildPatchedWindowsInstaller` takes; every default is the production one. */
export interface PatchedInstallerOptions {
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

export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  return hash.digest('hex')
}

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

function copyDirectoryWithHardlinks(source: string, destination: string): void {
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    const sourcePath = join(source, entry.name)
    const destinationPath = join(destination, entry.name)
    const info = lstatSync(sourcePath)
    if (info.isSymbolicLink()) throw new Error('Electrobun core must not contain symbolic links')
    if (info.isDirectory()) {
      mkdirSync(destinationPath)
      copyDirectoryWithHardlinks(sourcePath, destinationPath)
    } else if (info.isFile()) {
      hardlinkOrCopy(sourcePath, destinationPath)
    } else {
      throw new Error('Electrobun core contains an unsupported filesystem object')
    }
  }
}

function copyTreeWithHardlinks(sourceRoot: string, destinationRoot: string): void {
  if (existsSync(destinationRoot)) {
    throw new Error('Patched Electrobun core destination already exists')
  }
  mkdirSync(destinationRoot, { recursive: true })
  copyDirectoryWithHardlinks(sourceRoot, destinationRoot)
}

export async function installPatchedExtractor({
  officialCoreRoot,
  patchedCoreRoot,
  builtExtractor,
}: {
  officialCoreRoot: string
  patchedCoreRoot: string
  builtExtractor: string
}): Promise<PatchedExtractorIdentity> {
  const manifest = JSON.parse(
    readFileSync(join(officialCoreRoot, 'native-devkit.json'), 'utf8')
  ) as WindowsDevkitManifest
  const extractorName = validateWindowsDevkitManifest(manifest)
  const officialExtractor = join(officialCoreRoot, extractorName)
  const patchedExtractor = join(patchedCoreRoot, extractorName)
  if (!lstatSync(officialExtractor).isFile()) {
    throw new Error('Pinned Electrobun core extractor is missing')
  }

  const builtBytes = readFileSync(builtExtractor)
  assertWindowsX64GuiExecutable(builtBytes)
  const officialSha256Before = await sha256File(officialExtractor)
  const builtSha256 = createHash('sha256').update(builtBytes).digest('hex')

  copyTreeWithHardlinks(officialCoreRoot, patchedCoreRoot)
  unlinkSync(patchedExtractor)
  copyFileSync(builtExtractor, patchedExtractor)

  if ((await sha256File(officialExtractor)) !== officialSha256Before) {
    throw new Error(
      'Building the patched core modified Hutch’s official cached Electrobun extractor'
    )
  }
  if ((await sha256File(patchedExtractor)) !== builtSha256) {
    throw new Error('Patched Electrobun core does not contain the built extractor bytes')
  }
  return { extractorName, officialSha256Before, builtSha256 }
}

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

export async function downloadPinnedZig(
  archivePath: string,
  {
    fetchImpl = fetch,
    expectedSize = ZIG_WINDOWS_X64_SIZE,
    expectedSha256 = ZIG_WINDOWS_X64_SHA256,
  }: {
    fetchImpl?: PinnedDownloadFetch
    expectedSize?: number
    expectedSha256?: string
  } = {}
): Promise<void> {
  const response = await fetchImpl(ZIG_WINDOWS_X64_URL, { redirect: 'follow' })
  if (!response.ok || !response.body) {
    throw new Error(`Could not download pinned Zig ${ZIG_VERSION}`)
  }
  if (new URL(response.url).hostname !== 'ziglang.org') {
    throw new Error('Pinned Zig download redirected away from ziglang.org')
  }
  // The body arrives as a `fetch` stream, which is the readable stream `fromWeb` takes.
  const body = response.body as Parameters<typeof Readable.fromWeb>[0]
  await pipeline(Readable.fromWeb(body), createWriteStream(archivePath, { flags: 'wx' }))
  if (statSync(archivePath).size !== expectedSize) {
    throw new Error('Pinned Zig Windows archive has an unexpected size')
  }
  if ((await sha256File(archivePath)) !== expectedSha256) {
    throw new Error('Pinned Zig Windows archive failed its official SHA-256 check')
  }
}

function ensurePinnedUpstream(sourceRoot: string, runCommand: RunCommand = run): void {
  runCommand('git', ['init', sourceRoot])
  runCommand('git', ['-C', sourceRoot, 'remote', 'add', 'origin', ELECTROBUN_SOURCE_URL])
  runCommand('git', ['-C', sourceRoot, 'fetch', '--depth=1', 'origin', ELECTROBUN_SOURCE_COMMIT])
  runCommand('git', ['-C', sourceRoot, 'checkout', '--detach', 'FETCH_HEAD'])
  const actual = runCommand('git', ['-C', sourceRoot, 'rev-parse', 'HEAD'], { capture: true })
  if (actual !== ELECTROBUN_SOURCE_COMMIT) {
    throw new Error('Fetched Electrobun source does not match the pinned upstream commit')
  }
}

// CircleCI cloud Windows resource classes. A self-hosted runner class is `<namespace>/<name>`
// (adea-ai/windows is a long-lived machine), so it never matches.
export const CIRCLECI_CLOUD_WINDOWS_CLASSES = [
  'windows.medium',
  'windows.large',
  'windows.xlarge',
  'windows.2xlarge',
]

// GitLab CI Windows build hosts. The self-hosted runner is a long-lived machine, so it is not
// "disposable" in CircleCI's sense; it is a CI-only Windows build host that holds no developer
// installation the patched installer must stay out of. A job names its host in
// ADEA_CI_BUILD_HOST, the way a CircleCI job names its resource class, and an undeclared host is
// still refused — a developer's own Windows machine never matches this list.
export const GITLAB_CI_WINDOWS_BUILD_HOSTS = ['adea-windows-11']

/**
 * The run-owned scratch root when this is a CI build host, else undefined.
 * GitHub Actions: its run identity and RUNNER_TEMP. CircleCI: a cloud executor only, named by the
 * job's ADEA_CI_RESOURCE_CLASS (set in .circleci/config.yml beside resource_class), with its build
 * number and the job-owned RUNNER_TEMP that scripts/release/desktop-release.sh creates. GitLab: a declared
 * CI build host, its pipeline id, and the same job-owned RUNNER_TEMP.
 */
export function disposableRunnerTemp(env: NodeJS.ProcessEnv): string | undefined {
  const runnerTemp = env.RUNNER_TEMP
  if (!runnerTemp) return undefined
  if (env.GITHUB_ACTIONS === 'true')
    return env.GITHUB_RUN_ID && env.GITHUB_RUN_ATTEMPT ? runnerTemp : undefined
  if (
    env.CIRCLECI === 'true' &&
    /^[1-9]\d{0,19}$/.test(env.CIRCLE_BUILD_NUM ?? '') &&
    CIRCLECI_CLOUD_WINDOWS_CLASSES.includes(env.ADEA_CI_RESOURCE_CLASS ?? '') &&
    isAbsolute(runnerTemp) &&
    existsSync(runnerTemp) &&
    statSync(runnerTemp).isDirectory()
  )
    return runnerTemp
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

export async function buildPatchedWindowsInstaller({
  repositoryRoot = resolve(import.meta.dirname, '../..'),
  env = process.env,
  platform = process.platform,
  arch = process.arch,
  runCommand = run,
  fetchImpl = fetch,
  zigArchiveSize = ZIG_WINDOWS_X64_SIZE,
  zigArchiveSha256 = ZIG_WINDOWS_X64_SHA256,
  now = () => performance.now(),
  logStage = (message: string) => console.log(message),
}: PatchedInstallerOptions = {}): Promise<void> {
  if (platform !== 'win32' || arch !== 'x64') {
    throw new Error('The patched Electrobun installer build requires a native Windows x64 runner')
  }
  const runnerTemp = disposableRunnerTemp(env)
  if (!runnerTemp) {
    throw new Error(
      'The patched Electrobun installer build requires a GitHub Actions runner, a CircleCI cloud executor or a declared GitLab CI build host'
    )
  }

  const bunExecutable = process.execPath
  const scratch = mkdtempSync(join(runnerTemp, 'adea-electrobun-shortcut-'))
  let hutchHome: string | undefined
  const shellRoot = join(repositoryRoot, 'apps', 'desktop', 'shell')
  let stage: { name: string; startedAt: number } | undefined
  function startStage(name: string) {
    if (stage) {
      logStage(`Windows installer stage ${stage.name}: ${Math.round(now() - stage.startedAt)} ms`)
    }
    stage = { name, startedAt: now() }
  }
  function finishStage() {
    if (stage) {
      logStage(`Windows installer stage ${stage.name}: ${Math.round(now() - stage.startedAt)} ms`)
    }
  }

  try {
    startStage('hutch-prepare')
    hutchHome = mkdtempSync(join(runnerTemp, 'adea-hutch-'))
    const childEnv = { ...env, HUTCH_HOME: hutchHome }
    runCommand(bunExecutable, ['x', '--bun', 'electrobun', 'prepare'], {
      cwd: shellRoot,
      env: childEnv,
    })

    startStage('source-and-patch')
    const sourceRoot = join(scratch, 'electrobun-source')
    const archivePath = join(scratch, 'zig-windows-x64.zip')
    const zigRoot = join(scratch, 'zig-toolchain')
    mkdirSync(zigRoot)
    ensurePinnedUpstream(sourceRoot, runCommand)

    // The framework's command (linked by the desktop package) verifies the checkout,
    // the patch and every patched file against their pinned digests.
    runCommand(bunExecutable, ['x', 'adea-patch-electrobun-shortcuts', sourceRoot], {
      cwd: join(repositoryRoot, 'apps', 'desktop'),
      env: childEnv,
    })

    startStage('zig-download-and-verification')
    await downloadPinnedZig(archivePath, {
      fetchImpl,
      expectedSize: zigArchiveSize,
      expectedSha256: zigArchiveSha256,
    })
    startStage('zig-extraction-and-verification')
    const systemRoot = env.SystemRoot ?? env.WINDIR
    if (!systemRoot) throw new Error('Windows system directory is unavailable')
    const bsdtar = join(systemRoot, 'System32', 'tar.exe')
    if (!/^bsdtar\s/i.test(runCommand(bsdtar, ['--version'], { capture: true }))) {
      throw new Error('Windows extractor build requires the qualified system bsdtar')
    }
    runCommand(bsdtar, ['-xf', archivePath, '-C', zigRoot])
    const zig = join(zigRoot, `zig-x86_64-windows-${ZIG_VERSION}`, 'zig.exe')
    if (runCommand(zig, ['version'], { capture: true }) !== ZIG_VERSION) {
      throw new Error('Downloaded Zig executable does not report the pinned version')
    }

    const extractorRoot = join(sourceRoot, 'package', 'src', 'extractor')
    const zigEnv = {
      ...childEnv,
      ZIG_LOCAL_CACHE_DIR: join(scratch, 'zig-local-cache'),
      ZIG_GLOBAL_CACHE_DIR: join(scratch, 'zig-global-cache'),
    }
    startStage('shortcut-helper')
    const shortcutTestHelper = join(scratch, 'shortcut-test-helper.exe')
    runCommand(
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
    if (!existsSync(shortcutTestHelper))
      throw new Error('Windows shortcut test helper was not built')
    startStage('shortcut-tests')
    runCommand(zig, ['build', 'test', '-Doptimize=ReleaseFast', ...ZIG_WINDOWS_TARGET], {
      cwd: extractorRoot,
      env: { ...zigEnv, ELECTROBUN_WINDOWS_SHORTCUT_TEST_HELPER: shortcutTestHelper },
    })
    startStage('extractor-build')
    runCommand(zig, ['build', '-Doptimize=ReleaseFast', ...ZIG_WINDOWS_TARGET], {
      cwd: extractorRoot,
      env: zigEnv,
    })
    const builtExtractor = join(extractorRoot, 'zig-out', 'bin', 'extractor.exe')
    assertWindowsX64GuiExecutable(readFileSync(builtExtractor))

    startStage('patched-core')
    const officialCoreRoot = join(
      hutchHome,
      'releases',
      'electrobun',
      ELECTROBUN_VERSION,
      'windows-x64'
    )
    const patchedCoreRoot = join(scratch, 'patched-electrobun-core')
    const patchedIdentity = await installPatchedExtractor({
      officialCoreRoot,
      patchedCoreRoot,
      builtExtractor,
    })
    startStage('installer-package')
    const buildEnv = { ...childEnv, HUTCH_ELECTROBUN_DEVKIT_ROOT: patchedCoreRoot }
    runCommand(bunExecutable, ['x', '--bun', 'electrobun', 'build', '--env=stable'], {
      cwd: shellRoot,
      env: buildEnv,
    })
    if (!existsSync(join(shellRoot, 'artifacts', 'win-x64-Adea-Setup.zip'))) {
      throw new Error('Patched Electrobun build did not produce the Windows installer ZIP')
    }
    console.log(
      `Built Electrobun ${ELECTROBUN_VERSION} source ${ELECTROBUN_SOURCE_COMMIT}; ` +
        `Zig ${ZIG_VERSION}; extractor SHA-256 ${patchedIdentity.builtSha256}`
    )
  } finally {
    try {
      finishStage()
    } finally {
      if (hutchHome) rmSync(hutchHome, { recursive: true, force: true })
      rmSync(scratch, { recursive: true, force: true })
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(import.meta.filename)) {
  if (process.platform === 'win32' && !process.versions.bun) {
    throw new Error('Run the Windows Electrobun installer builder with the pinned Bun executable')
  }
  await buildPatchedWindowsInstaller()
}
