// Settings › Cloud sync, the shell side (adea-ai/adea#1867). What the person turned on (Octy chats,
// coding agents, artifacts) is kept in `desktop-state/device-sync.json`, all off by default. The Pi
// device manager reads it on every reconcile, so a switch starts, stops or changes the sync engine
// without restarting the host or the relay.
//
// Status carries no file name or content, only the switches, the engine's state and the workspace's
// storage use.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { SyncedSnapshot } from '@adea-ai/api-client/synced-library'

import { writeFileDurably } from './durable-file'
import { readJsonStateForUpdate } from './json-state-file'
import {
  PI_SYNC_KINDS,
  type PiDeviceSyncHandle,
  type PiSyncApproval,
  type PiSyncErased,
  type PiSyncKind,
  type PiSyncKinds,
  type PiSyncStatus,
  type PiSyncUsage,
} from './pi-device/sync/surface'

/** What `device_sync_status` answers; mirrors `DeviceSyncStatus` in workspace-ui's platform. */
export type DeviceSyncStatusReply = Readonly<{
  /** What is turned on. */
  kinds: PiSyncKinds
  /** Whether anything is. */
  enabled: boolean
  state:
    | 'off'
    | 'unavailable'
    | 'starting'
    | 'syncing'
    | 'synced'
    | 'waiting_for_key'
    | 'waiting_for_approval'
    | 'storage_full'
    | 'offline'
    | 'failed'
  lastSyncedAt?: string
  /** Changes Adea refused for good, kept until the person has seen them. */
  refused?: number
  approval?: PiSyncApproval
  usage?: PiSyncUsage
  /** Sync is off because the copy was deleted on another computer; until it is turned on again. */
  copyDeleted?: true
}>

/** How long after turning sync on a copy found deleted counts as deleted before that. */
const DEVICE_SYNC_RESTART_MS = 10 * 60_000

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

/**
 * The switches as saved. Earlier versions kept one switch for everything, beside a folder: that
 * choice was made without being told what is sent, so it counts as off until it is made again.
 */
function kindsOf(value: Record<string, unknown> | null | undefined): PiSyncKinds {
  const saved = value?.kinds as Partial<Record<PiSyncKind, unknown>> | undefined
  return {
    chats: saved?.chats === true,
    agents: saved?.agents === true,
    artifacts: saved?.artifacts === true,
  }
}

const anyOn = (kinds: PiSyncKinds) => PI_SYNC_KINDS.some((kind) => kinds[kind])

/** The persisted choice; anything unreadable or malformed reads as off. */
export function readDeviceSyncKinds(stateDir: string): PiSyncKinds {
  try {
    return kindsOf(JSON.parse(readFileSync(join(stateDir, FILE), 'utf8')))
  } catch {
    return kindsOf(undefined)
  }
}

/** Saves one switch; refused while the saved ones cannot be read, so they are not lost. */
function updateDeviceSyncKinds(
  stateDir: string,
  change: Partial<PiSyncKinds>,
  copyDeleted = false
): void {
  const path = join(stateDir, FILE)
  const saved = readJsonStateForUpdate(path)
  // What a newer version keeps here too stays. The old switch is off, so an earlier version opened
  // on this machine does not go on filling and sending the folder.
  const next = {
    ...saved,
    enabled: false,
    kinds: { ...kindsOf(saved), ...change },
    copyDeleted: copyDeleted ? true : undefined,
  }
  writeFileDurably(path, JSON.stringify(next))
}

const ALL_OFF: PiSyncKinds = { chats: false, agents: false, artifacts: false }

/** Whether sync is off because the copy was deleted on another computer. */
function readCopyDeleted(stateDir: string): boolean {
  try {
    return JSON.parse(readFileSync(join(stateDir, FILE), 'utf8'))?.copyDeleted === true
  } catch {
    return false
  }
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

export function createDeviceSyncSettings(
  options: Readonly<{
    stateDir: string
    /** The running engine, while one runs (pi-device manager). */
    running: () => Readonly<{ handle: PiDeviceSyncHandle }> | undefined
    /** Whether an account is signed in; sync only ever starts with one. Absent, assumed. */
    signedIn?: () => boolean
    /** Brings the engine in line with the saved choice (the pi-device manager's reconcile). */
    reconcile: () => Promise<unknown>
    /** Deletes the workspace's copy from Adea's servers; throws when it was not deleted. */
    erase?: () => Promise<PiSyncErased | 'not_running'>
    now?: () => number
  }>
) {
  const now = options.now ?? Date.now
  // When the person last turned something on in this run.
  let turnedOnAt = Number.NEGATIVE_INFINITY
  let usage: { at: number; handle: PiDeviceSyncHandle; value: PiSyncUsage } | undefined

  const kinds = () => readDeviceSyncKinds(options.stateDir)

  /** What the engine should send, or nothing while every switch is off. */
  function target(): PiSyncKinds | undefined {
    const current = kinds()
    return anyOn(current) ? current : undefined
  }

  async function readUsage(handle: PiDeviceSyncHandle): Promise<PiSyncUsage | undefined> {
    if (usage?.handle === handle && now() - usage.at < DEVICE_SYNC_USAGE_TTL_MS) return usage.value
    try {
      const value = await handle.usage?.()
      if (value) usage = { at: now(), handle, value }
    } catch {
      // A failed reading keeps the last one; the state already says why sync is not working.
    }
    return usage?.value
  }

  async function status(): Promise<DeviceSyncStatusReply> {
    const current = kinds()
    if (!anyOn(current))
      return {
        kinds: current,
        enabled: false,
        state: 'off',
        ...(readCopyDeleted(options.stateDir) ? { copyDeleted: true } : {}),
      }
    const running = options.running()
    if (!running) return { kinds: current, enabled: true, state: 'unavailable' }
    const engine: PiSyncStatus = running.handle.status?.() ?? { state: 'starting' }
    const used = await readUsage(running.handle)
    return {
      kinds: current,
      enabled: true,
      state: engine.state === 'stopped' ? 'unavailable' : engine.state,
      ...(engine.refused ? { refused: engine.refused } : {}),
      ...(engine.lastSyncedAt ? { lastSyncedAt: engine.lastSyncedAt } : {}),
      ...(engine.approval ? { approval: engine.approval } : {}),
      ...(used ? { usage: used } : {}),
    }
  }

  /**
   * Another computer deleted the copy, so this one stops sending. Unless the person turned sync on
   * here after that, which the first round finds: then a new copy starts, as they asked.
   */
  async function copyDeleted(found: Readonly<{ first: boolean }>): Promise<'off' | 'restart'> {
    if (found.first && now() - turnedOnAt < DEVICE_SYNC_RESTART_MS) return 'restart'
    updateDeviceSyncKinds(options.stateDir, ALL_OFF, true)
    await options.reconcile()
    return 'off'
  }

  /** The running engine's reader, or a refusal while sync is off or still starting. */
  function syncedLibrary() {
    if (!target()) throw new Error('device_sync_off')
    const library = options.running()?.handle.synced?.()
    if (!library) throw new Error('device_sync_starting')
    return library
  }

  const handlers: Record<string, (args?: Record<string, unknown>) => unknown> = {
    device_sync_status: () => status(),
    device_sync_set_kind: async (args) => {
      const kind = PI_SYNC_KINDS.find((known) => known === args?.kind)
      if (!kind || typeof args?.enabled !== 'boolean')
        throw new Error('invalid device sync setting')
      updateDeviceSyncKinds(options.stateDir, { [kind]: args.enabled })
      turnedOnAt = args.enabled ? now() : Number.NEGATIVE_INFINITY
      await options.reconcile()
      return status()
    },
    // Sync goes off first and stays off if the copy could not be deleted: the person asked for both.
    device_sync_delete_copy: async () => {
      if (anyOn(kinds())) {
        updateDeviceSyncKinds(options.stateDir, ALL_OFF)
        await options.reconcile()
      }
      const erased = (await options.erase?.()) ?? 'not_running'
      if (erased !== 'deleted') throw new Error(`device_sync_${erased}`)
      return status()
    },
    // Agent view's Synced section on this machine: the shell reads the log with its own key and the
    // renderer is handed names, sizes and times, then bytes only for an item it asks to open.
    device_sync_synced_refresh: async (): Promise<DeviceSyncedRefreshReply> => {
      if (!target()) return { available: false, reason: 'off' }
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
      if (target() && running?.handle.syncNow) await running.handle.syncNow()
      return status()
    },
  }

  return { target, status, copyDeleted, handlers }
}
