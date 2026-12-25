// Settings › Device sync, the shell side (adea-ai/adea#1867). The person's choice (sync on or off,
// and which folder) is kept in `desktop-state/device-sync.json`, off by default. The Pi device
// manager reads it on every reconcile, so toggling or moving the folder starts, stops or moves the
// sync engine without restarting the host or the relay.
//
// The renderer never names a path: it asks the shell to pick a folder (native open panel), show
// the folder, or sync now, and the shell acts on the folder it holds. Status carries no file name
// or content, only the folder the person chose (home shortened to `~`), the engine's state, a
// conflict count and the workspace's storage use.
import { childEnvPath, windowsSystemEnv } from './env-path'
import { mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, sep } from 'node:path'

import type { SyncedSnapshot } from '@adea-ai/api-client/synced-library'

import { writeFileDurably } from './durable-file'
import { readJsonStateForUpdate } from './json-state-file'
import {
  defaultPiSyncRoot,
  type PiDeviceSyncHandle,
  type PiSyncApproval,
  type PiSyncStatus,
  type PiSyncUsage,
} from './pi-device/sync/surface'
import { isPathInside } from './path-contains'

export type DeviceSyncSetting = Readonly<{ enabled: boolean; root?: string }>

/** What `device_sync_status` answers; mirrors `DeviceSyncStatus` in workspace-ui's platform. */
export type DeviceSyncStatusReply = Readonly<{
  enabled: boolean
  folder: string
  state:
    | 'off'
    | 'unavailable'
    | 'starting'
    | 'syncing'
    | 'synced'
    | 'waiting_for_key'
    | 'waiting_for_approval'
    | 'storage_full'
    | 'folder_missing'
    | 'offline'
    | 'failed'
  lastSyncedAt?: string
  conflicts: number
  /** Changes Adea refused for good, kept until the person has seen them. */
  refused?: number
  approval?: PiSyncApproval
  usage?: PiSyncUsage
}>

/**
 * Synced items cross the shell bridge as base64 inside one reply, so the largest item the renderer
 * may open or save this way is bounded. A larger one is refused, not cut.
 */
const SYNCED_BRIDGE_MAX_BYTES = 64 * 1000 * 1000

/** What `device_sync_synced_refresh` answers: the log's items, or why this machine cannot read it. */
export type DeviceSyncedRefreshReply =
  | Readonly<{ available: false; reason: 'off' | 'signed_out' | 'starting' }>
  | Readonly<{ available: true; snapshot: SyncedSnapshot }>

/** How long a storage reading is reused: it is a signed network call, and the panel polls. */
const DEVICE_SYNC_USAGE_TTL_MS = 60_000

const FILE = 'device-sync.json'

function settingOf(value: Record<string, unknown> | null | undefined): DeviceSyncSetting {
  const root = value?.root
  return {
    enabled: value?.enabled === true,
    ...(typeof root === 'string' && isAbsolute(root) ? { root } : {}),
  }
}

/** The persisted choice; anything unreadable or malformed reads as off with the default folder. */
export function readDeviceSyncSetting(stateDir: string): DeviceSyncSetting {
  try {
    return settingOf(JSON.parse(readFileSync(join(stateDir, FILE), 'utf8')))
  } catch {
    return { enabled: false }
  }
}

/** Saves one part of the choice; refused while the saved one cannot be read, so it is not lost. */
function updateDeviceSyncSetting(stateDir: string, change: Partial<DeviceSyncSetting>): void {
  const path = join(stateDir, FILE)
  const saved = readJsonStateForUpdate(path)
  // What a newer version keeps here too stays.
  const next = { ...saved, ...settingOf(saved), ...change }
  writeFileDurably(path, JSON.stringify(next))
}

/** The id of a synced item the renderer asks for; it names an item the log listed, nothing else. */
function syncedItemId(args: Record<string, unknown> | undefined): string {
  const id = args?.id
  if (typeof id !== 'string' || id === '' || id.length > 200) throw new Error('invalid synced item')
  return id
}

function encodeBridgeBytes(bytes: Uint8Array): string {
  if (bytes.byteLength > SYNCED_BRIDGE_MAX_BYTES) throw new Error('synced_item_too_large')
  return Buffer.from(bytes).toString('base64')
}

/** The folder as the panel shows it: under the home folder, `~/…`. */
export function displaySyncFolder(root: string, home = homedir()): string {
  if (root === home) return '~'
  return root.startsWith(home + sep)
    ? `~/${root
        .slice(home.length + 1)
        .split(sep)
        .join('/')}`
    : root
}

/** The folder behind any link; one that cannot be read keeps its name. */
function realFolder(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

/** How long the opener may run before it counts as having opened the folder. */
const REVEAL_WAIT_MS = 10_000

type RevealSpawn = (
  command: string[],
  env: Record<string, string | undefined>
) => { exited: Promise<number> }

const spawnOpener: RevealSpawn = (command, env) => {
  const child = Bun.spawn(command, { env, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' })
  child.unref()
  return child
}

/**
 * Opens a folder in Finder (or the system file manager); never a file, never a URL. An opener still
 * running after a while counts as opened: on Linux `xdg-open` may be the file manager itself.
 */
export async function revealFolderInFileManager(
  path: string,
  options: Readonly<{
    platform?: NodeJS.Platform
    env?: Record<string, string | undefined>
    spawn?: RevealSpawn
    waitMs?: number
  }> = {}
): Promise<void> {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const command =
    platform === 'darwin'
      ? ['open', path]
      : platform === 'linux'
        ? ['xdg-open', path]
        : ['explorer', path]
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const child = (options.spawn ?? spawnOpener)(command, {
      // A Linux file manager needs the session's own environment (display, D-Bus, theme).
      ...(platform === 'linux' ? env : { ...windowsSystemEnv(), LC_ALL: 'C' }),
      PATH: childEnvPath(env, platform, '/usr/bin:/bin'),
    })
    const exitCode = await Promise.race([
      child.exited,
      new Promise<number>((resolve) => {
        timer = setTimeout(() => resolve(0), options.waitMs ?? REVEAL_WAIT_MS)
      }),
    ])
    // Explorer exits with 1 when it did open the folder, so its code says nothing.
    if (exitCode !== 0 && platform !== 'win32') throw new Error('opener failed')
  } catch (error) {
    throw new Error('device_sync_reveal_failed', { cause: error })
  } finally {
    clearTimeout(timer)
  }
}

export function createDeviceSyncSettings(
  options: Readonly<{
    stateDir: string
    /** The synced folder when the person has not picked one. */
    defaultRoot?: string
    /** The running engine and its folder, while one runs (pi-device manager). */
    running: () => Readonly<{ root: string; handle: PiDeviceSyncHandle }> | undefined
    /** Whether an account is signed in; sync only ever starts with one. Absent, assumed. */
    signedIn?: () => boolean
    /** Brings the engine in line with the saved choice (the pi-device manager's reconcile). */
    reconcile: () => Promise<unknown>
    /** The native folder picker; absent, `device_sync_choose_folder` is refused. */
    pickFolder?: (request: Readonly<{ startingFolder?: string }>) => Promise<readonly string[]>
    reveal?: (path: string) => Promise<void>
    now?: () => number
    home?: string
  }>
) {
  const now = options.now ?? Date.now
  const defaultRoot = options.defaultRoot ?? defaultPiSyncRoot(options.home)
  let usage: { at: number; root: string; value: PiSyncUsage } | undefined

  const setting = () => readDeviceSyncSetting(options.stateDir)
  const root = () => setting().root ?? defaultRoot

  /** The folder the engine should sync, or none while sync is off. */
  function target(): Readonly<{ root: string }> | undefined {
    const current = setting()
    return current.enabled ? { root: current.root ?? defaultRoot } : undefined
  }

  async function readUsage(
    running: Readonly<{ root: string; handle: PiDeviceSyncHandle }>
  ): Promise<PiSyncUsage | undefined> {
    if (usage && usage.root === running.root && now() - usage.at < DEVICE_SYNC_USAGE_TTL_MS)
      return usage.value
    try {
      const value = await running.handle.usage?.()
      if (value) usage = { at: now(), root: running.root, value }
    } catch {
      // A failed reading keeps the last one; the state already says why sync is not working.
    }
    return usage?.value
  }

  async function status(): Promise<DeviceSyncStatusReply> {
    const current = setting()
    const folder = displaySyncFolder(current.root ?? defaultRoot, options.home)
    if (!current.enabled) return { enabled: false, folder, state: 'off', conflicts: 0 }
    const running = options.running()
    if (!running) return { enabled: true, folder, state: 'unavailable', conflicts: 0 }
    const engine: PiSyncStatus = running.handle.status?.() ?? { state: 'starting', conflicts: 0 }
    const used = await readUsage(running)
    return {
      enabled: true,
      folder,
      state: engine.state === 'stopped' ? 'unavailable' : engine.state,
      conflicts: engine.conflicts,
      ...(engine.refused ? { refused: engine.refused } : {}),
      ...(engine.lastSyncedAt ? { lastSyncedAt: engine.lastSyncedAt } : {}),
      ...(engine.approval ? { approval: engine.approval } : {}),
      ...(used ? { usage: used } : {}),
    }
  }

  async function save(change: Partial<DeviceSyncSetting>): Promise<DeviceSyncStatusReply> {
    updateDeviceSyncSetting(options.stateDir, change)
    await options.reconcile()
    return status()
  }

  /** The running engine's reader, or a refusal while sync is off or still starting. */
  function syncedLibrary() {
    if (!setting().enabled) throw new Error('device_sync_off')
    const library = options.running()?.handle.synced?.()
    if (!library) throw new Error('device_sync_starting')
    return library
  }

  const handlers: Record<string, (args?: Record<string, unknown>) => unknown> = {
    device_sync_status: () => status(),
    device_sync_set_enabled: (args) => {
      if (typeof args?.enabled !== 'boolean')
        return Promise.reject(new Error('invalid device sync setting'))
      return save({ enabled: args.enabled })
    },
    // The shell opens the picker and keeps the path; the renderer only learns the new status.
    device_sync_choose_folder: async () => {
      if (!options.pickFolder) throw new Error('folder_picker_unavailable')
      const [picked] = await options.pickFolder({ startingFolder: root() })
      if (typeof picked !== 'string' || !isAbsolute(picked)) return status()
      // The home folder (or one above it) would send every private file on this computer to the
      // other machines, and ADEA's own state changes with every round, so that one never settles.
      const folder = realFolder(picked)
      const state = realFolder(options.stateDir)
      if (
        isPathInside(folder, realFolder(options.home ?? homedir())) ||
        isPathInside(folder, state) ||
        isPathInside(state, folder)
      )
        throw new Error('device_sync_folder_refused')
      if (picked === root()) options.running()?.handle.chooseAgain?.()
      return save({ root: picked })
    },
    device_sync_reveal: () => {
      const folder = root()
      mkdirSync(folder, { recursive: true })
      return (options.reveal ?? revealFolderInFileManager)(folder).then(() => null)
    },
    // Agent view's Synced section on this machine: the shell reads the log with its own key and the
    // renderer is handed names, sizes and times, then bytes only for an item it asks to open.
    device_sync_synced_refresh: async (): Promise<DeviceSyncedRefreshReply> => {
      if (!setting().enabled) return { available: false, reason: 'off' }
      const library = options.running()?.handle.synced?.()
      if (!library)
        return {
          available: false,
          reason: options.signedIn?.() === false ? 'signed_out' : 'starting',
        }
      return { available: true, snapshot: await library.refresh() }
    },
    device_sync_synced_open: async (args) => {
      const content = await syncedLibrary().open({ id: syncedItemId(args) })
      if (content.kind === 'text') return content
      return {
        kind: content.kind,
        contentType: content.contentType,
        bytes: encodeBridgeBytes(content.bytes),
      }
    },
    device_sync_synced_download: async (args) => ({
      bytes: encodeBridgeBytes(await syncedLibrary().download({ id: syncedItemId(args) })),
    }),
    device_sync_now: async () => {
      const running = options.running()
      if (setting().enabled && running?.handle.syncNow) await running.handle.syncNow()
      return status()
    },
  }

  return { target, status, handlers }
}
