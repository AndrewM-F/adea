// ccusage is not bundled with Adea. The app ships only `resources/ccusage/{package.json,bun.lock}`
// (a few KB): the exact ccusage version and the sha512 integrity of `ccusage` and all six
// `@ccusage/ccusage-<os>-<cpu>` platform packages. When the user turns the Usage app on, Adea copies
// those two files into `<data>/tools/ccusage/` and runs its own Bun's frozen, script-free install
// there. Bun refuses any package whose bytes differ from the lockfile, so a tampered download or a
// tampered lockfile fails closed. Adea then runs the platform package's static native binary
// directly (no Node, no JS wrapper).
//
// The install is isolated from the user's own Bun setup: a private package cache (so integrity is
// checked against a fresh download, never a shared cache), a local bunfig with the hoisted linker,
// and a private HOME/XDG_CONFIG_HOME so a global ~/.bunfig.toml cannot change any of it.
//
// After an Adea update ships a new lockfile, the next use sees the installed lockfile differ and
// reinstalls. The binary's sha256 is recorded at install and checked before every run. Turning
// Usage off deletes the folder. Renovate bumps the package.json/bun.lock like any npm dependency.
import { envPath } from '../env-path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { withTelemetryOptOut } from '../telemetry-opt-out'

const CCUSAGE_INSTALL_TIMEOUT_MS = 120_000

export type CcusageInstallErrorCode =
  | 'ccusage_not_installed'
  | 'ccusage_install_failed'
  | 'ccusage_digest_mismatch'
  | 'ccusage_unsupported'

export class CcusageInstallError extends Error {
  constructor(
    readonly code: CcusageInstallErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'CcusageInstallError'
  }
}

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/** The platform package suffix ccusage publishes for a Node platform/arch pair. */
function ccusageTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string {
  const os = ({ darwin: 'darwin', linux: 'linux', win32: 'win32' } as Record<string, string>)[
    platform
  ]
  const cpu = ({ arm64: 'arm64', x64: 'x64' } as Record<string, string>)[arch]
  if (!os || !cpu)
    throw new CcusageInstallError(
      'ccusage_unsupported',
      `ccusage has no build for ${platform}/${arch}`
    )
  return `${os}-${cpu}`
}

export type RunInstall = (
  bun: string,
  args: readonly string[],
  options: Readonly<{ cwd: string; env: Record<string, string> }>
) => Promise<Readonly<{ exitCode: number; output: string }>>

/** Argv-only, bounded spawn of Bun's installer. */
const runBunInstall: RunInstall = (bun, args, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(bun, [...args], {
      cwd: options.cwd,
      env: withTelemetryOptOut(options.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    const append = (chunk: Buffer) => {
      if (output.length < 16_384) output += chunk.toString('utf8')
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new CcusageInstallError('ccusage_install_failed', 'installing ccusage took too long'))
    }, CCUSAGE_INSTALL_TIMEOUT_MS)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolve({ exitCode: code ?? -1, output })
    })
  })

export type CcusageInstallerInput = Readonly<{
  /** The shipped `resources/ccusage` folder (package.json + bun.lock). */
  shippedDir: string
  /** `<data>/tools/ccusage`. */
  root: string
  /** Adea's own Bun (the shell's `process.execPath`). */
  bun: string
  run?: RunInstall
  platform?: NodeJS.Platform
  arch?: string
}>

type InstalledRecord = Readonly<{ lockSha256: string; binarySha256: string; target: string }>

export type CcusageInstaller = Readonly<{
  /** The pinned version the shipped package.json names. */
  version(): string
  /** The verified binary, or undefined when it isn't installed or the shipped lockfile moved on. */
  verified(): string | undefined
  /** Installs (or reinstalls) the pinned version; returns the verified binary. Single-flight. */
  install(): Promise<string>
  /** Deletes the install (turning Usage off). */
  remove(): void
}>

const passThrough = (names: readonly string[]): Record<string, string> =>
  Object.fromEntries(
    names.flatMap((name) => {
      const value = process.env[name]
      return value ? [[name, value]] : []
    })
  )

export function createCcusageInstaller(input: CcusageInstallerInput): CcusageInstaller {
  const run = input.run ?? runBunInstall
  const target = () => ccusageTarget(input.platform, input.arch)
  const binaryName = () => (target().startsWith('win32') ? 'ccusage.exe' : 'ccusage')
  const binaryPath = () =>
    join(input.root, 'node_modules', '@ccusage', `ccusage-${target()}`, 'bin', binaryName())
  const recordPath = join(input.root, 'adea-install.json')
  const shippedLock = () => readFileSync(join(input.shippedDir, 'bun.lock'))
  let inFlight: Promise<string> | undefined

  function version(): string {
    try {
      const manifest = JSON.parse(readFileSync(join(input.shippedDir, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>
      }
      return manifest.dependencies?.ccusage ?? 'unknown'
    } catch {
      return 'unknown'
    }
  }

  function verified(): string | undefined {
    const binary = binaryPath()
    if (!existsSync(binary) || !existsSync(recordPath)) return undefined
    let record: InstalledRecord
    try {
      record = JSON.parse(readFileSync(recordPath, 'utf8')) as InstalledRecord
    } catch {
      throw new CcusageInstallError(
        'ccusage_digest_mismatch',
        'the ccusage install record is unreadable'
      )
    }
    // A newer Adea ships a newer lockfile: not an error, just a reinstall.
    if (record.lockSha256 !== sha256(shippedLock()) || record.target !== target()) return undefined
    if (sha256(readFileSync(binary)) !== record.binarySha256)
      throw new CcusageInstallError(
        'ccusage_digest_mismatch',
        'the installed ccusage changed after ADEA verified it'
      )
    return binary
  }

  async function installOnce(): Promise<string> {
    const lock = shippedLock()
    rmSync(input.root, { recursive: true, force: true })
    mkdirSync(join(input.root, '.home'), { recursive: true, mode: 0o700 })
    copyFileSync(join(input.shippedDir, 'package.json'), join(input.root, 'package.json'))
    writeFileSync(join(input.root, 'bun.lock'), lock)
    writeFileSync(join(input.root, 'bunfig.toml'), '[install]\nlinker = "hoisted"\nexact = true\n')
    const home = join(input.root, '.home')
    const env: Record<string, string> = {
      PATH: envPath() ?? '',
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: home,
      BUN_INSTALL_CACHE_DIR: join(input.root, '.cache'),
      NO_COLOR: '1',
      // Network settings only: a proxy or a private CA must still reach the npm registry.
      ...passThrough([
        'HTTP_PROXY',
        'HTTPS_PROXY',
        'NO_PROXY',
        'http_proxy',
        'https_proxy',
        'no_proxy',
        'NODE_EXTRA_CA_CERTS',
        'SSL_CERT_FILE',
        'TMPDIR',
      ]),
    }
    let result: Awaited<ReturnType<RunInstall>>
    try {
      result = await run(
        input.bun,
        ['install', '--frozen-lockfile', '--production', '--ignore-scripts', '--no-progress'],
        { cwd: input.root, env }
      )
    } catch (error) {
      rmSync(input.root, { recursive: true, force: true })
      throw error instanceof CcusageInstallError
        ? error
        : new CcusageInstallError(
            'ccusage_install_failed',
            error instanceof Error ? error.message : 'the installer did not start'
          )
    }
    const binary = binaryPath()
    if (result.exitCode !== 0 || !existsSync(binary)) {
      rmSync(input.root, { recursive: true, force: true })
      const integrity = /integrity|checksum/i.test(result.output)
      throw new CcusageInstallError(
        integrity ? 'ccusage_digest_mismatch' : 'ccusage_install_failed',
        integrity
          ? 'a downloaded ccusage package did not match the checksum ADEA pins'
          : `ccusage could not be installed (exit ${result.exitCode}); check your connection and retry`
      )
    }
    // The package cache is only needed during install; the folder keeps just what runs.
    rmSync(join(input.root, '.cache'), { recursive: true, force: true })
    writeFileSync(
      recordPath,
      `${JSON.stringify({ lockSha256: sha256(lock), binarySha256: sha256(readFileSync(binary)), target: target() })}\n`
    )
    return binary
  }

  return {
    version,
    verified,
    install() {
      inFlight ??= installOnce().finally(() => {
        inFlight = undefined
      })
      return inFlight
    },
    remove() {
      rmSync(input.root, { recursive: true, force: true })
    },
  }
}

/** The shipped lockfile folder: packaged `Resources/app/ccusage`, else the checkout's resources. */
export function shippedCcusageDir(entryDir: string): string {
  const packaged = join(entryDir, '..', 'ccusage')
  return existsSync(join(packaged, 'bun.lock'))
    ? packaged
    : join(entryDir, '..', '..', 'resources', 'ccusage')
}
