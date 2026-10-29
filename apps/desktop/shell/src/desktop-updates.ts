// Signed in-app updates on the shared framework update system: the channel the
// user picked (`desktop-state/update-channel.json`), discovery of that channel's
// signed release descriptor for this platform, verified download, a staged swap
// beside the install, and the framework's post-exit helper that swaps it in and
// relaunches. `resumeUpdate` reports and cleans up after a helper on the next
// start. The release workflows (apps/desktop/release-config.json) publish the
// descriptors; the trust root is `releaseSigningKeys` in the same file.
//
// The command surface (commands.ts) serves these through the existing
// `desktop_update_*` commands, so the web client's framework update adapter
// drives them unchanged.
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, realpath, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { createChannelUpdateManager } from '@adea-ai/app-framework/channel-update-manager'
import type { InstallerPlatform } from '@adea-ai/app-framework/installer-layout'
import { isUpdateChannel, type UpdateChannel } from '@adea-ai/app-framework/release-version'
import type { ReleaseTrust } from '@adea-ai/app-framework/signed-release'
import { createUpdateChannelStore } from '@adea-ai/app-framework/update-channel-store'
import {
  armUpdateHelper,
  resumeUpdate,
  scheduleUpdateShutdown,
  stageUpdateSwap,
} from '@adea-ai/app-framework/update-install'
import releaseConfig from '../../release-config.json' with { type: 'json' }

export { isUpdateChannel, type UpdateChannel }

const REPOSITORY = 'adea-ai/adea'
const RELEASES_URL = `https://github.com/${REPOSITORY}/releases`
/** Where electrobun.config.ts ships the framework's update helper, under `Resources/app`. */
export const UPDATE_HELPER = 'update-helper.js'
/** Largest signed archive accepted for download. */
const MAX_DOWNLOAD_BYTES = 1024 * 1024 * 1024
/** Largest tree an archive may expand to. */
const MAX_EXPANDED_BYTES = 4 * 1024 * 1024 * 1024
/** Lets the install reply reach the window before the app quits. */
const QUIT_DELAY_MS = 250

/** Mirrors `DesktopUpdatePhase` in apps/web/src/lib/desktop-update.ts. */
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'current'
  | 'unavailable'
  | 'available'
  | 'downloading'
  | 'installing'
  | 'installed'
  | 'failed'

/** Mirrors `DesktopUpdate` in apps/web/src/lib/desktop-update.ts. */
export type UpdateStatus = {
  current_version: string
  available_version: string | null
  release_date: string | null
  release_notes: string | null
  changelog: string
  github_url: string
  phase: UpdatePhase
  downloaded_bytes: number
  total_bytes: number | null
  error: string | null
  restart_required: boolean
}

type Manager = Pick<
  ReturnType<typeof createChannelUpdateManager>,
  'status' | 'readChannel' | 'saveChannel' | 'check' | 'install'
>
type ManagerPhase = ReturnType<Manager['status']>['phase']

/** The release platform this host runs on, or null where Adea ships no build. */
export function updatePlatform(
  platform: string = process.platform,
  arch: string = process.arch
): InstallerPlatform | null {
  if (platform === 'darwin' && arch === 'arm64') return 'macos-arm64'
  if (platform === 'win32' && arch === 'x64') return 'windows-x64'
  if (platform === 'linux' && arch === 'x64') return 'linux-x64'
  return null
}

/**
 * The installed app tree the swap replaces: the `.app` bundle on macOS, the
 * app directory elsewhere. The host entry runs from `Resources/app/bun`.
 */
export function installTarget(entryDirectory: string, platform: InstallerPlatform): string {
  return resolve(
    entryDirectory,
    ...(platform === 'macos-arm64' ? ['..', '..', '..', '..'] : ['..', '..', '..'])
  )
}

/** Each channel's signed descriptor for `platform`, as release-config.json names them. */
export function discoveryNames(platform: InstallerPlatform): Record<UpdateChannel, string> {
  return {
    stable: `stable-${platform}.json`,
    'pre-release': `daily-${platform}.json`,
    dev: `dev-${platform}.json`,
  }
}

/** What a descriptor must match: this app, repository and platform, signed by a configured key. */
export function updateTrust(
  platform: InstallerPlatform,
  keys: Readonly<Record<string, string>> = releaseConfig.releaseSigningKeys
): Omit<ReleaseTrust, 'channel'> {
  const [os, arch] = {
    'macos-arm64': ['darwin', 'arm64'],
    'windows-x64': ['win32', 'x64'],
    'linux-x64': ['linux', 'x64'],
  }[platform] as [ReleaseTrust['platform'], ReleaseTrust['arch']]
  return {
    appId: releaseConfig.appId,
    repository: REPOSITORY,
    platform: os,
    arch,
    keys: new Map(Object.entries(keys)),
  }
}

/**
 * The installed changelog: the repository's release history, which
 * electrobun.config.ts copies next to the bundled main process. A missing or
 * unreadable file degrades to an empty changelog.
 */
function installedChangelog(entryDirectory: string): string {
  const path = join(entryDirectory, '..', 'CHANGELOG.md')
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : ''
  } catch {
    return ''
  }
}

const PHASES: Readonly<Record<ManagerPhase, UpdatePhase>> = {
  idle: 'idle',
  checking: 'checking',
  current: 'current',
  available: 'available',
  downloading: 'downloading',
  staging: 'installing',
  staged: 'installed',
  failed: 'failed',
}

export type UpdaterOptions = {
  currentVersion: string
  changelog?: string
  /** Null where updates cannot apply (an unsupported platform). */
  manager: Manager | null
  /** Hand off to the post-exit helper and quit, after a staged install the user asked to restart. */
  restart(version: string): Promise<void>
}

/** The update commands over a framework channel update manager. */
export function createUpdater(options: UpdaterOptions) {
  const { manager, currentVersion } = options
  const changelog = options.changelog ?? ''
  let lastTag: string | null = null
  // One check at a time; a status read while idle starts one, so the
  // pending-update badge never needs a second checker.
  let inFlight: Promise<UpdateStatus> | null = null
  const snapshot = (): UpdateStatus => {
    const state = manager?.status()
    const available = state?.availableVersion ?? null
    if (available) lastTag = `v${available}`
    return {
      current_version: currentVersion,
      available_version: available,
      release_date: null,
      release_notes: null,
      changelog,
      github_url: lastTag ? `${RELEASES_URL}/tag/${lastTag}` : RELEASES_URL,
      phase: state ? PHASES[state.phase] : 'unavailable',
      downloaded_bytes: 0,
      total_bytes: null,
      error: state?.error ?? null,
      restart_required: state?.phase === 'staged',
    }
  }
  const active = (): Manager => {
    if (!manager) throw new Error('Signed updates are not available for this Adea build')
    return manager
  }
  const check = (): Promise<UpdateStatus> => {
    if (!manager) return Promise.resolve(snapshot())
    inFlight ??= manager
      .check()
      .then(snapshot)
      .finally(() => {
        inFlight = null
      })
    return inFlight
  }
  return {
    status(): UpdateStatus | Promise<UpdateStatus> {
      return manager?.status().phase === 'idle' ? check() : (inFlight ?? snapshot())
    },
    check,
    channel(): Promise<UpdateChannel> {
      return manager ? manager.readChannel() : Promise.resolve('stable')
    },
    saveChannel(channel: unknown): Promise<UpdateChannel> {
      if (!isUpdateChannel(channel)) throw new Error('unknown update channel')
      return active().saveChannel(channel)
    },
    async install(args?: Record<string, unknown>): Promise<UpdateStatus> {
      const updates = active()
      if (args?.approved !== true) throw new Error('the update was not approved')
      if (typeof args.expectedVersion !== 'string' || args.expectedVersion.length > 64)
        throw new Error('the update install request is invalid')
      const state = await updates.install({ approved: true, expectedVersion: args.expectedVersion })
      if (state.phase === 'staged' && args.restart !== false && state.availableVersion)
        await options.restart(state.availableVersion)
      return snapshot()
    },
  }
}

export type DesktopUpdates = ReturnType<typeof createUpdater>

/**
 * The updater for the app running from `entryDirectory`. Clears downloads left
 * by an earlier run and reports what an earlier helper did.
 */
export async function createDesktopUpdater(options: {
  entryDirectory: string
  dataDirectory: string
  currentVersion: string
  quit(): void
  log(line: string): void
}): Promise<DesktopUpdates> {
  const platform = updatePlatform()
  const changelog = installedChangelog(options.entryDirectory)
  if (!platform)
    return createUpdater({
      currentVersion: options.currentVersion,
      changelog,
      manager: null,
      restart: async () => {},
    })
  const trust = updateTrust(platform)
  const target = installTarget(options.entryDirectory, platform)
  const resumed = await resumeUpdate({ target }).catch((error: unknown) => {
    options.log(`update resume failed: ${String(error)}`)
    return null
  })
  if (resumed?.status === 'updated') options.log(`updated to Adea ${resumed.version}`)
  // The channel lives with the shell's other file-backed state (commands.ts).
  const stateDirectory = join(options.dataDirectory, 'desktop-state')
  await mkdir(stateDirectory, { recursive: true, mode: 0o700 })
  const downloads = join(options.dataDirectory, 'updates')
  await rm(downloads, { recursive: true, force: true })
  await mkdir(downloads, { recursive: true, mode: 0o700 })
  const manager = createChannelUpdateManager({
    store: createUpdateChannelStore(await realpath(stateDirectory)),
    trust,
    discoveryNames: discoveryNames(platform),
    currentVersion: options.currentVersion,
    directory: await realpath(downloads),
    maxBytes: MAX_DOWNLOAD_BYTES,
    async stage({ descriptor, path, directory }) {
      try {
        await stageUpdateSwap({
          descriptor,
          trust: { ...trust, channel: descriptor.channel },
          currentVersion: options.currentVersion,
          approved: true,
          approvedVersion: descriptor.version,
          target,
          appName: releaseConfig.appName,
          platform,
          renderer: 'cef',
          archive: path,
          maxCompressedBytes: MAX_DOWNLOAD_BYTES,
          maxExpandedBytes: MAX_EXPANDED_BYTES,
        })
      } finally {
        await rm(directory, { recursive: true, force: true })
      }
    },
  })
  return createUpdater({
    currentVersion: options.currentVersion,
    changelog,
    manager,
    async restart(version) {
      await scheduleUpdateShutdown({
        reserve: () => ({}),
        cancelReservation: () => {},
        arm: () =>
          armUpdateHelper({
            target,
            platform,
            version,
            helperScript: join(options.entryDirectory, '..', UPDATE_HELPER),
          }),
        quit: () => {
          setTimeout(options.quit, QUIT_DELAY_MS)
          return true
        },
      })
    },
  })
}
