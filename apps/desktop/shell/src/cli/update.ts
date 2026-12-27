// `adea update`: moves an installed `adea` CLI to the newest release on its channel.
//
// It reads the desktop release feed (`releaseFeed` in release-config.json) with the desktop's
// signed-update policy: the channel pointer must list the channel's descriptor
// (`cli-<channel>-<platform>.json`), which must be signed by a key in release-config.json for the
// `dev.adea.cli` identity, this repository, channel and platform and name an archive in the same
// feed release, and the downloaded archive must match the size and SHA-256 the descriptor signs. The archive is then unpacked beside the
// running release, checked against its own manifest, run once (`--version` must report the signed
// version) and only then switched in, with the same layout the install scripts use:
//
// - macOS and Linux: releases under `ADEA_CLI_HOME` (default `$XDG_DATA_HOME/adea-cli-releases`)
//   and the `adea` link in `ADEA_BIN_DIR` (default `~/.local/bin`).
// - Windows: releases under `%LOCALAPPDATA%\Programs\adea-cli` and the `bin\adea.cmd` shim there.
//
// The release that is running keeps its files, and so do the one a live `adea serve` was started
// from and any release an installed service unit still names (a unit written before units named the
// launcher link); older ones are removed. Nothing is changed until the new release has passed every
// check, and a lock file in the releases directory keeps a second update out meanwhile.
// Staging directories an interrupted update left behind are swept at the start of the next one.
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import {
  basename,
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
  win32,
} from 'node:path'

import { updatePlatform, updateTrust } from '@adea-ai/app-framework/desktop-updater'
import { isReleaseVersion, versionLessThan } from '@adea-ai/app-framework/release-version'
import type { ReleaseTrust, VerifiedRelease } from '@adea-ai/app-framework/signed-release'
import { discoverSignedRelease } from '@adea-ai/app-framework/update-discovery'
import { downloadVerifiedRelease } from '@adea-ai/app-framework/update-download'

import releaseConfig from '../../../release-config.json' with { type: 'json' }
import { serviceUnitPath } from './service-units'
import { acquireProcessLock, liveServeProcess, readServeStatus } from './state'

const CLI_UPDATE_REPOSITORY = 'adea-ai/adea'
// Adea publishes only daily and stable; development uses the Adea (Dev) developer app.
const CLI_UPDATE_CHANNELS = ['stable', 'daily'] as const
export type CliUpdateChannel = (typeof CLI_UPDATE_CHANNELS)[number]
const CLI_PLATFORMS = [
  'macos-arm64',
  'macos-x64',
  'linux-x64',
  'linux-arm64',
  'windows-x64',
] as const
export type CliPlatform = (typeof CLI_PLATFORMS)[number]

/** The largest archive an update downloads; a release is far smaller. */
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024
const RELEASE_ROOT = new RegExp(`^adea-cli-v(.+)-(${CLI_PLATFORMS.join('|')})$`)
/** What an update stages in the releases directory, and an interrupted one may leave there. */
const UPDATE_LEFTOVER = new RegExp(
  `^(\\.adea-update-.+|\\.adea-cli-v.+-(${CLI_PLATFORMS.join('|')})\\.new)$`
)
/** Leftovers younger than this may belong to an update still running, and are left alone. */
const UPDATE_LEFTOVER_AGE_MS = 60 * 60_000
/** Held in the releases directory by the one update that may change it. */
const UPDATE_LOCK = '.adea-update.lock'
/** Longer than the checks that block this process, so a live update's lock never looks stale. */
const UPDATE_LOCK_STALE_MS = 15 * 60_000
const UPDATE_LOCK_TOUCH_MS = 30_000

/** The platform of a release root directory (`adea-cli-v<version>-<platform>`), or null. */
function releaseRootPlatform(name: string): CliPlatform | null {
  const match = RELEASE_ROOT.exec(name)
  return match && isReleaseVersion(match[1]) ? (match[2] as CliPlatform) : null
}

export function parseCliUpdateChannel(value: string | undefined): CliUpdateChannel | undefined {
  if (value === undefined) return undefined
  if ((CLI_UPDATE_CHANNELS as readonly string[]).includes(value)) return value as CliUpdateChannel
  throw new Error('--channel must be stable or daily')
}

/**
 * The channel a version follows when none was chosen: stable, or daily for an old dev build
 * (the dev channel is retired, and daily is the nearest channel that still moves).
 */
export function defaultUpdateChannel(version: string): CliUpdateChannel {
  return /-dev\.\d+$/.test(version) ? 'daily' : 'stable'
}

/** The CLI release platform of this host, or null where no CLI is published. */
export function cliPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): CliPlatform | null {
  const target = updatePlatform(platform, arch)
  return target !== null && (CLI_PLATFORMS as readonly string[]).includes(target)
    ? (target as CliPlatform)
    : null
}

/** What a CLI descriptor must match to be trusted: the release key policy for `dev.adea.cli`. */
export function cliUpdateTrust(
  platform: CliPlatform,
  channel: CliUpdateChannel,
  keys: Readonly<Record<string, string>> = releaseConfig.releaseSigningKeys
): ReleaseTrust {
  const trust = updateTrust(platform, {
    appId: releaseConfig.commandArtifacts.cli.appId,
    repository: CLI_UPDATE_REPOSITORY,
    feed: `${releaseConfig.releaseFeed.base}${releaseConfig.releaseFeed.app}/`,
    keys,
  })
  if (!trust) throw new Error('No release signing keys are configured')
  return { ...trust, channel }
}

/** The signed descriptor the release workflow publishes for this channel and platform. */
export function cliDiscoveryName(channel: CliUpdateChannel, platform: CliPlatform): string {
  return `cli-${channel}-${platform}.json`
}

/** Where an installed CLI lives: its release directory, its siblings and the link on PATH. */
export type CliInstall = Readonly<{
  platform: CliPlatform
  /** The directory holding every unpacked `adea-cli-<tag>-<platform>` release. */
  releasesDir: string
  /** The running release's directory name. */
  current: string
  /** The PATH entry the install scripts made: a symlink (macOS, Linux) or a `.cmd` shim. */
  link: Readonly<{ kind: 'symlink' | 'shim'; path: string }>
}>

/**
 * The install the running CLI belongs to, or null for a checkout run or any layout the install
 * scripts did not make. `entryDir` is the directory of the running `adea.js` (`<release>/lib`).
 */
export function locateCliInstall(
  entryDir: string,
  options: Readonly<{
    platform: CliPlatform
    environment: Record<string, string | undefined>
    home?: string
  }>
): CliInstall | null {
  // The install's paths in its own platform's form, whichever platform computes them.
  const path = options.platform === 'windows-x64' ? win32 : posix
  const root = path.dirname(path.resolve(entryDir))
  const name = path.basename(root)
  if (
    path.basename(path.resolve(entryDir)) !== 'lib' ||
    releaseRootPlatform(name) !== options.platform
  )
    return null
  const releasesDir = path.dirname(root)
  if (options.platform === 'windows-x64')
    return {
      platform: options.platform,
      releasesDir,
      current: name,
      link: { kind: 'shim', path: path.join(releasesDir, 'bin', 'adea.cmd') },
    }
  const binDir =
    options.environment.ADEA_BIN_DIR || path.join(options.home ?? homedir(), '.local', 'bin')
  return {
    platform: options.platform,
    releasesDir,
    current: name,
    link: { kind: 'symlink', path: path.join(binDir, 'adea') },
  }
}

/**
 * The launcher on PATH when it is the one the install scripts made and it runs a release in this
 * install (`adea update` keeps it pointed at the newest one); null otherwise.
 */
export function installedLauncher(install: CliInstall): string | null {
  return linkOwnership(install) === 'owned' ? install.link.path : null
}

/** Whether the PATH entry is the installer's (`owned`), absent, or someone else's. */
function linkOwnership(install: CliInstall): 'owned' | 'missing' | 'foreign' {
  const { path } = install.link
  if (install.link.kind === 'shim') {
    if (!existsSync(path)) return 'missing'
    return /\\adea-cli-[^\\]+\\bin\\adea\.cmd"/.test(readFileSync(path, 'utf8'))
      ? 'owned'
      : 'foreign'
  }
  let existing: string
  try {
    if (!lstatSync(path).isSymbolicLink()) return 'foreign'
    existing = readlinkSync(path)
  } catch {
    return 'missing'
  }
  const resolved = isAbsolute(existing) ? existing : resolve(dirname(path), existing)
  const [release, bin] = [dirname(dirname(resolved)), basename(dirname(resolved))]
  // Compare real paths too: the installer links the releases directory as it was spelled, which
  // may pass through a linked home directory, while the running CLI knows only its real path.
  return releaseRootPlatform(basename(release)) !== null &&
    bin === 'bin' &&
    (dirname(release) === install.releasesDir ||
      realPath(dirname(release)) === realPath(install.releasesDir))
    ? 'owned'
    : 'foreign'
}

function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** Removes staging directories an interrupted update left behind (Ctrl-C skips `finally`). */
function sweepUpdateLeftovers(releasesDir: string, now: number): void {
  let entries: string[]
  try {
    entries = readdirSync(releasesDir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!UPDATE_LEFTOVER.test(entry)) continue
    const path = join(releasesDir, entry)
    try {
      if (now - lstatSync(path).mtimeMs < UPDATE_LEFTOVER_AGE_MS) continue
      rmSync(path, { recursive: true, force: true })
    } catch {
      // Gone already, or not ours to remove: the next update tries again.
    }
  }
}

/** Release directories an installed service unit names; an update never removes them. */
function releasesNamedByServiceUnits(
  install: CliInstall,
  dataDir: string | undefined,
  home: string | undefined
): Set<string> {
  const platform =
    install.platform === 'windows-x64'
      ? 'win32'
      : install.platform.startsWith('linux-')
        ? 'linux'
        : 'darwin'
  const path = serviceUnitPath(platform, {
    ...(home === undefined ? {} : { home }),
    ...(dataDir ? { dataDir } : {}),
  })
  const named = new Set<string>()
  if (!path) return named
  let unit: string
  try {
    unit = readFileSync(path, 'utf8')
  } catch {
    return named
  }
  // Compare real paths too: the releases directory may be reached through a link.
  const prefixes = new Set([install.releasesDir, realPath(install.releasesDir)])
  for (const entry of readdirSync(install.releasesDir))
    if (
      releaseRootPlatform(entry) !== null &&
      [...prefixes].some((prefix) => unit.includes(join(prefix, entry)))
    )
      named.add(entry)
  return named
}

type CliUpdateRunResult = { status: number | null; stdout: string; stderr?: string }
export type CliUpdateRun = (argv: readonly string[]) => CliUpdateRunResult

function runCommand(argv: readonly string[]): CliUpdateRunResult {
  try {
    const result = Bun.spawnSync([...argv], { stdout: 'pipe', stderr: 'pipe', timeout: 120_000 })
    return {
      status: result.exitCode,
      stdout: result.stdout.toString(),
      stderr: result.stderr.toString(),
    }
  } catch {
    return { status: null, stdout: '' }
  }
}

function tarCommand(platform: CliPlatform, environment: Record<string, string | undefined>) {
  // install.ps1 uses the tar.exe Windows ships; elsewhere the system tar, as install.sh does.
  return platform === 'windows-x64'
    ? join(environment.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar'
}

/** Every archive entry sits under the one release root, with no absolute or parent segment. */
export function checkArchiveListing(listing: string, root: string): boolean {
  const entries = listing.split(/\r?\n/).filter((line) => line.length > 0)
  if (entries.length === 0) return false
  return entries.every((entry) => {
    const path = entry.replace(/\/$/, '')
    if (path.includes('\\') || path.startsWith('/') || /^[A-Za-z]:/.test(path)) return false
    const parts = path.split('/')
    return parts[0] === root && parts.every((part) => part !== '..' && part !== '.' && part !== '')
  })
}

/** A verbose listing (GNU tar or bsdtar) names only regular files (`-`) and directories (`d`). */
export function checkArchiveTypes(listing: string): boolean {
  const lines = listing.split(/\r?\n/).filter((line) => line.length > 0)
  return lines.length > 0 && lines.every((line) => line[0] === '-' || line[0] === 'd')
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function filesUnder(root: string, directory = root, found: string[] = []): string[] {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    const info = lstatSync(path)
    if (info.isDirectory()) filesUnder(root, path, found)
    else if (info.isFile()) found.push(relative(root, path).split(sep).join('/'))
    else throw new Error('the release holds an entry that is not a file or directory')
  }
  return found
}

/** The unpacked release matches its own manifest exactly: the same files, sizes and digests. */
function checkReleaseManifest(root: string, version: string): void {
  let manifest: { version?: unknown; files?: Record<string, { sha256?: unknown; bytes?: unknown }> }
  try {
    manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
  } catch {
    throw new Error('the release has no readable manifest')
  }
  if (manifest.version !== version || typeof manifest.files !== 'object' || !manifest.files)
    throw new Error('the release manifest does not name the signed version')
  const listed = Object.keys(manifest.files).toSorted()
  const present = filesUnder(root)
    .filter((path) => path !== 'manifest.json')
    .toSorted()
  if (listed.length !== present.length || listed.some((path, index) => path !== present[index]))
    throw new Error('the release files differ from its manifest')
  for (const path of listed) {
    const entry = manifest.files[path]!
    const file = join(root, ...path.split('/'))
    if (entry.bytes !== lstatSync(file).size || entry.sha256 !== sha256(file))
      throw new Error(`the release file ${path} differs from its manifest`)
  }
}

export type CliUpdateResult =
  | Readonly<{ status: 'current'; version: string; channel: CliUpdateChannel }>
  | Readonly<{ status: 'available'; version: string; channel: CliUpdateChannel }>
  | Readonly<{
      status: 'updated'
      from: string
      version: string
      channel: CliUpdateChannel
      /** The new release's launcher. */
      launcher: string
      /** The PATH entry now runs the new release; false when it was not the installer's. */
      linked: boolean
      link: string
    }>

/** The channel has no release yet: the feed answers 404 for its pointer. */
export class UnpublishedChannelError extends Error {
  constructor(channel: CliUpdateChannel, cause: unknown) {
    super(`There is no ${channel} release of ADEA Server yet. Nothing was changed.`, { cause })
    this.name = 'UnpublishedChannelError'
  }
}

/**
 * Check for, and unless `check` is set install, the newest signed release on `channel`. Throws
 * with a reason the operator can act on; nothing is switched unless every check passed.
 */
export async function updateCli(
  options: Readonly<{
    currentVersion: string
    channel: CliUpdateChannel
    platform: CliPlatform
    /** Absent for a checkout run, which can only check. */
    install: CliInstall | null
    check?: boolean
    environment?: Record<string, string | undefined>
    keys?: Readonly<Record<string, string>>
    fetchImpl?: typeof fetch
    run?: CliUpdateRun
    /** The CLI's data directory, which names a running serve and, on Windows, its service. */
    dataDir?: string
    /** Where the per-user service units live; the user's home by default. */
    home?: string
    now?: () => number
    /** How long a download may go without a byte. */
    downloadStallMs?: number
    /** Moves a replaced or old release out of the way; Windows refuses while it is running. */
    retire?: (from: string, to: string) => void
    /** The free bytes where the releases live, or undefined when unknown. */
    freeBytes?: (directory: string) => number | undefined
  }>
): Promise<CliUpdateResult> {
  const { currentVersion, channel, platform, install } = options
  const environment = options.environment ?? process.env
  const run = options.run ?? runCommand
  const now = options.now ?? Date.now
  const retire = options.retire ?? renameSync
  const trust = cliUpdateTrust(platform, channel, options.keys)
  const fetchImpl = options.fetchImpl ?? fetch
  let unpublished = false
  let descriptor: VerifiedRelease
  try {
    descriptor = await discoverSignedRelease({
      trust,
      discoveryName: cliDiscoveryName(channel, platform),
      fetch: (async (input, init) => {
        const response = await fetchImpl(input, init)
        if (response.status === 404 && String(input) === `${trust.feed}channels/${channel}.json`)
          unpublished = true
        return response
      }) as typeof fetch,
    })
  } catch (error) {
    if (unpublished) throw new UnpublishedChannelError(channel, error)
    throw new Error(`no signed ${channel} release was found: ${(error as Error).message}`, {
      cause: error,
    })
  }
  if (!versionLessThan(currentVersion, descriptor.version))
    return { status: 'current', version: currentVersion, channel }
  if (options.check) return { status: 'available', version: descriptor.version, channel }
  if (!install)
    throw new Error(
      'adea update replaces an installed ADEA Server; this one runs from a checkout. Install it ' +
        'with install.sh (ADEA_INSTALL=server) to update it.'
    )

  const root = `adea-cli-${descriptor.tag}-${platform}`
  const asset = `${root}.tar.gz`
  if (descriptor.asset.name !== asset) throw new Error('the signed release names another archive')
  const lock = acquireProcessLock(join(install.releasesDir, UPDATE_LOCK), UPDATE_LOCK_STALE_MS, now)
  if ('heldBy' in lock)
    throw new Error(
      `another adea update is running (pid ${lock.heldBy}); wait for it to finish and try again`
    )
  const touching = setInterval(() => lock.touch(), UPDATE_LOCK_TOUCH_MS)
  let staging: string | undefined
  try {
    sweepUpdateLeftovers(install.releasesDir, now())
    // The archive and the files it unpacks to, which are never smaller than it.
    const needed = descriptor.asset.size * 2
    const free = (options.freeBytes ?? freeBytes)(install.releasesDir)
    if (free !== undefined && free < needed)
      throw new Error(
        `not enough disk space in ${install.releasesDir}: the update needs at least ` +
          `${Math.ceil(needed / 1024 / 1024)} MB. Nothing was changed.`
      )
    staging = mkdtempSync(join(install.releasesDir, '.adea-update-'))
    let download: Awaited<ReturnType<typeof downloadVerifiedRelease>>
    try {
      download = await downloadVerifiedRelease({
        descriptor,
        directory: staging,
        maxBytes: MAX_ARCHIVE_BYTES,
        ...(options.downloadStallMs ? { timeoutMs: options.downloadStallMs } : {}),
        fetch: fetchImpl,
      })
    } catch (error) {
      // Nothing here cancels a download, so a cancelled one ran into the stall limit.
      if (/stalled|cancelled/.test((error as Error).message))
        throw new Error('the download stalled; check the connection and run adea update again', {
          cause: error,
        })
      throw error
    }
    const archive = join(staging, asset)
    renameSync(download.path, archive)
    const tar = tarCommand(platform, environment)
    const listing = run([tar, '-tzf', archive])
    if (listing.status !== 0 || !checkArchiveListing(listing.stdout, root))
      throw new Error('the release archive has entries outside its release directory')
    // Only regular files and directories, as the release packs them: no links or devices.
    const types = run([tar, '-tvzf', archive])
    if (types.status !== 0 || !checkArchiveTypes(types.stdout))
      throw new Error('the release archive holds an entry that is not a file or directory')
    const created = mkdtempSync(join(staging, 'unpacked-'))
    const unpacked = run([tar, '-xzf', archive, '-C', created])
    if (unpacked.status !== 0) {
      const reason = unpacked.stderr?.trim().split(/\r?\n/)[0]
      throw new Error(`the release archive could not be unpacked${reason ? `: ${reason}` : ''}`)
    }
    const tree = join(created, root)
    checkReleaseManifest(tree, descriptor.version)
    const launcherName = platform === 'windows-x64' ? 'adea.cmd' : 'adea'
    const reported = run([join(tree, 'bin', launcherName), '--version'])
    if (reported.status !== 0 || reported.stdout.trim() !== descriptor.version)
      throw new Error('the new release does not run on this machine')

    const target = join(install.releasesDir, root)
    if (!intactRelease(target, descriptor.version)) {
      // Rename the checked tree into place, so a release directory is either absent or complete.
      // A damaged copy moves aside first, and back if the new one cannot take its place.
      const replaced = join(staging, 'replaced')
      const existed = existsSync(target)
      if (existed) retire(target, replaced)
      try {
        renameSync(tree, target)
      } catch (error) {
        if (existed) renameSync(replaced, target)
        throw error
      }
    }
    const launcher = join(target, 'bin', launcherName)

    const linked = switchLink(install, root, launcher)
    retireOldReleases(install, root, staging, retire, options.dataDir, options.home, now)
    return {
      status: 'updated',
      from: currentVersion,
      version: descriptor.version,
      channel,
      launcher,
      linked,
      link: install.link.path,
    }
  } finally {
    clearInterval(touching)
    if (staging)
      try {
        rmSync(staging, { recursive: true, force: true })
      } catch {
        // A file still in use must not fail a finished update: a later one sweeps this directory.
      }
    lock.release()
  }
}

function freeBytes(directory: string): number | undefined {
  try {
    const { bavail, blocks, bsize } = statfsSync(directory)
    return blocks > 0 ? bavail * bsize : undefined
  } catch {
    return undefined
  }
}

/** Whether `root` already holds the release whole, so a service running it is left undisturbed. */
function intactRelease(root: string, version: string): boolean {
  try {
    checkReleaseManifest(root, version)
    return true
  } catch {
    return false
  }
}

/**
 * Remove every release but the new one, the running one, any a service unit names and the one a
 * running serve was started from. Each moves out in one rename, so one that is still in use on
 * Windows stays whole; the update has already succeeded, so that is not its failure.
 */
function retireOldReleases(
  install: CliInstall,
  root: string,
  staging: string,
  retire: (from: string, to: string) => void,
  dataDir: string | undefined,
  home: string | undefined,
  now: () => number
): void {
  const kept = releasesNamedByServiceUnits(install, dataDir, home)
  kept.add(root).add(install.current)
  if (dataDir && liveServeProcess(dataDir, now)) {
    const version = readServeStatus(dataDir)?.version
    // A serve too old to record its version may run any of them.
    if (version === undefined) return
    kept.add(`adea-cli-v${version}-${install.platform}`)
  }
  for (const entry of readdirSync(install.releasesDir)) {
    if (releaseRootPlatform(entry) === null || kept.has(entry)) continue
    try {
      retire(join(install.releasesDir, entry), join(staging, entry))
    } catch {
      // Still in use: the next update tries again.
    }
  }
}

/**
 * Point the PATH entry at the new release in one rename. Only an entry the install scripts made
 * is replaced: a symlink into this releases directory, or the generated shim. A missing entry is
 * created; anything else is left alone and reported.
 */
function switchLink(install: CliInstall, root: string, launcher: string): boolean {
  const { path } = install.link
  const next = join(dirname(path), `.${basename(path)}.new`)
  rmSync(next, { force: true })
  if (linkOwnership(install) === 'foreign') return false
  if (install.link.kind === 'shim') {
    writeFileSync(next, `@echo off\r\n"%~dp0..\\${root}\\bin\\adea.cmd" %*\r\n`)
    renameSync(next, path)
    return true
  }
  if (!existsSync(dirname(path))) return false
  symlinkSync(launcher, next)
  renameSync(next, path)
  return true
}
