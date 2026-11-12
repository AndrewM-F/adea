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
// The release that is running keeps its files, since a service may still run it; older ones are
// removed. Nothing is changed until the new release has passed every check.
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

import { updatePlatform, updateTrust } from '@adea-ai/app-framework/desktop-updater'
import { isReleaseVersion, versionLessThan } from '@adea-ai/app-framework/release-version'
import type { ReleaseTrust, VerifiedRelease } from '@adea-ai/app-framework/signed-release'
import { discoverSignedRelease } from '@adea-ai/app-framework/update-discovery'
import { downloadVerifiedRelease } from '@adea-ai/app-framework/update-download'

import releaseConfig from '../../../release-config.json' with { type: 'json' }

const CLI_UPDATE_REPOSITORY = 'adea-ai/adea'
// Adea publishes only daily and stable; development uses the Adea (Dev) developer app.
const CLI_UPDATE_CHANNELS = ['stable', 'daily'] as const
export type CliUpdateChannel = (typeof CLI_UPDATE_CHANNELS)[number]
export type CliPlatform = 'macos-arm64' | 'linux-x64' | 'windows-x64'

/** The largest archive an update downloads; a release is far smaller. */
const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024
const RELEASE_ROOT = /^adea-cli-v(.+)-(macos-arm64|linux-x64|windows-x64)$/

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

const CLI_PLATFORMS: readonly string[] = ['macos-arm64', 'linux-x64', 'windows-x64']

/** The CLI release platform of this host, or null where no CLI is published. */
export function cliPlatform(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): CliPlatform | null {
  const target = updatePlatform(platform, arch)
  return target !== null && CLI_PLATFORMS.includes(target) ? (target as CliPlatform) : null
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
  const root = dirname(resolve(entryDir))
  const name = basename(root)
  if (basename(resolve(entryDir)) !== 'lib' || releaseRootPlatform(name) !== options.platform)
    return null
  const releasesDir = dirname(root)
  if (options.platform === 'windows-x64')
    return {
      platform: options.platform,
      releasesDir,
      current: name,
      link: { kind: 'shim', path: join(releasesDir, 'bin', 'adea.cmd') },
    }
  const binDir =
    options.environment.ADEA_BIN_DIR || join(options.home ?? homedir(), '.local', 'bin')
  return {
    platform: options.platform,
    releasesDir,
    current: name,
    link: { kind: 'symlink', path: join(binDir, 'adea') },
  }
}

export type CliUpdateRun = (argv: readonly string[]) => { status: number | null; stdout: string }

function runCommand(argv: readonly string[]): { status: number | null; stdout: string } {
  try {
    const result = Bun.spawnSync([...argv], { stdout: 'pipe', stderr: 'ignore', timeout: 120_000 })
    return { status: result.exitCode, stdout: result.stdout.toString() }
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
  }>
): Promise<CliUpdateResult> {
  const { currentVersion, channel, platform, install } = options
  const environment = options.environment ?? process.env
  const run = options.run ?? runCommand
  const trust = cliUpdateTrust(platform, channel, options.keys)
  let descriptor: VerifiedRelease
  try {
    descriptor = await discoverSignedRelease({
      trust,
      discoveryName: cliDiscoveryName(channel, platform),
      ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
    })
  } catch (error) {
    throw new Error(`no signed ${channel} release was found: ${(error as Error).message}`, {
      cause: error,
    })
  }
  if (!versionLessThan(currentVersion, descriptor.version))
    return { status: 'current', version: currentVersion, channel }
  if (options.check) return { status: 'available', version: descriptor.version, channel }
  if (!install)
    throw new Error(
      'adea update replaces an installed CLI; this one runs from a checkout. Install it with ' +
        'install.sh (ADEA_INSTALL=cli) to update it.'
    )

  const root = `adea-cli-${descriptor.tag}-${platform}`
  const asset = `${root}.tar.gz`
  if (descriptor.asset.name !== asset) throw new Error('the signed release names another archive')
  const staging = mkdtempSync(join(install.releasesDir, '.adea-update-'))
  try {
    const download = await downloadVerifiedRelease({
      descriptor,
      directory: staging,
      maxBytes: MAX_ARCHIVE_BYTES,
      ...(options.fetchImpl ? { fetch: options.fetchImpl } : {}),
    })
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
    if (run([tar, '-xzf', archive, '-C', created]).status !== 0)
      throw new Error('the release archive could not be unpacked')
    const tree = join(created, root)
    checkReleaseManifest(tree, descriptor.version)
    const launcherName = platform === 'windows-x64' ? 'adea.cmd' : 'adea'
    const reported = run([join(tree, 'bin', launcherName), '--version'])
    if (reported.status !== 0 || reported.stdout.trim() !== descriptor.version)
      throw new Error('the new release does not run on this machine')

    // Move the checked tree in under a temporary name, then rename it into place, so a release
    // directory is either absent or complete (as the install scripts do).
    const target = join(install.releasesDir, root)
    const incoming = join(install.releasesDir, `.${root}.new`)
    rmSync(incoming, { recursive: true, force: true })
    renameSync(tree, incoming)
    if (root !== install.current) rmSync(target, { recursive: true, force: true })
    renameSync(incoming, target)
    const launcher = join(target, 'bin', launcherName)

    const linked = switchLink(install, root, launcher)
    // Keep the new release and the running one; drop the rest.
    for (const entry of readdirSync(install.releasesDir)) {
      if (releaseRootPlatform(entry) === null || entry === root || entry === install.current)
        continue
      rmSync(join(install.releasesDir, entry), { recursive: true, force: true })
    }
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
    rmSync(staging, { recursive: true, force: true })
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
  if (install.link.kind === 'shim') {
    if (existsSync(path) && !/\\adea-cli-[^\\]+\\bin\\adea\.cmd"/.test(readFileSync(path, 'utf8')))
      return false
    writeFileSync(next, `@echo off\r\n"%~dp0..\\${root}\\bin\\adea.cmd" %*\r\n`)
    renameSync(next, path)
    return true
  }
  let existing: string | undefined
  try {
    const info = lstatSync(path)
    if (!info.isSymbolicLink()) return false
    existing = readlinkSync(path)
  } catch {
    existing = undefined
  }
  if (existing !== undefined) {
    const resolved = isAbsolute(existing) ? existing : resolve(dirname(path), existing)
    const owner = relative(install.releasesDir, resolved).split(sep)
    if (owner.length !== 3 || releaseRootPlatform(owner[0]!) === null || owner[1] !== 'bin')
      return false
  }
  if (!existsSync(dirname(path))) return false
  symlinkSync(launcher, next)
  renameSync(next, path)
  return true
}
