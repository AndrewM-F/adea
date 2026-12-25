// Carries the window's `localStorage` from the CEF profile to the system webview when macOS or
// Windows changes renderer (docs/decisions/0006, "Renderer change (2026-11-25)"). The two engines
// keep separate website data, so the device preferences the UI keeps in `localStorage` (the rail,
// editor, terminal toolbar, shortcuts, sound) would otherwise reset on the first system-webview
// launch.
//
// A CEF build saves a snapshot through the bridge (`renderer_storage_snapshot`): the whole store
// first, then (from a shell that answers with a `revision` and `delta: 1`) only the keys that
// changed since that revision. A delta on another revision is refused with `resync`, and the
// renderer sends the whole store again. A renderer that sends only whole stores, and a shell that
// answers without `delta`, keep the whole-store exchange. The first
// system-webview build passes it to the window as a main-frame preload, which fills the keys the
// new store does not have yet, once. The snapshot never travels over the loopback server, so no
// other local process can read it there, and it is removed a week after it was first applied, once
// at least two starts have handed it to a window (the first may have ended before its page loaded).
// IndexedDB (relay sessions, queued relay commands) is not carried: its keys are non-extractable,
// and the relay pairs again.
import { randomUUID } from 'node:crypto'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileAtomicSync } from './atomic-file'
import type { DesktopRenderer } from '@adea-ai/app-framework/renderer-profile'

export const RENDERER_STORAGE_SNAPSHOT_FILE = 'renderer-local-storage.json'
/**
 * Set in the new store once the snapshot has been applied there: `1`, or the names of the keys the
 * store had no room for.
 */
export const RENDERER_STORAGE_CARRIED_KEY = 'adea.renderer-storage-carried-over'

/** Whose account keys the store holds (packages/workspace-ui/src/account-storage.ts). */
const ACCOUNT_STORAGE_OWNER_KEY = 'adea:account-storage-owner:v1'

const MAX_ENTRIES = 2000
/** Characters across keys and values: Chromium's per-origin `localStorage` quota. */
const MAX_CHARACTERS = 5 * 1024 * 1024
const KEEP_AFTER_APPLY_MS = 7 * 24 * 60 * 60 * 1000
/** The delta message version this shell applies; the renderer sends deltas only after seeing it. */
const RENDERER_STORAGE_DELTA_VERSION = 1

type Snapshot = Readonly<{
  version: 1
  origin: string
  entries: Readonly<Record<string, string>>
  appliedAt?: number
  /** A later start handed it to a window again. */
  offeredAgain?: true
  /** Names this content for the renderer's next delta; absent in files older shells wrote. */
  revision?: string
}>

/** The keys set or removed since the shell's `baseRevision`. */
type RendererStorageDelta = Readonly<{
  version: number
  baseRevision: string
  set: Readonly<Record<string, string>>
  remove: readonly string[]
}>

export type RendererStorageAnswer =
  | Readonly<{ wanted: false }>
  | Readonly<{ wanted: true; revision: string; delta: typeof RENDERER_STORAGE_DELTA_VERSION }>
  /** The delta does not apply to what the shell holds: send the whole store. */
  | Readonly<{ wanted: true; resync: true }>

/** The platforms whose window moves from CEF to the system webview. */
const MOVING_PLATFORMS = new Set(['darwin', 'win32'])

/** Whether this shell should keep a snapshot: a CEF window on a platform that is moving off CEF. */
export function wantsRendererStorageSnapshot(platform: string, renderer: DesktopRenderer): boolean {
  return renderer === 'cef' && MOVING_PLATFORMS.has(platform)
}

/** The renderer's entries, or a throw when they are not a bounded string map. */
export function parseRendererStorageEntries(value: unknown): Record<string, string> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('invalid renderer storage')
  const entries = Object.entries(value)
  if (entries.length > MAX_ENTRIES) throw new Error('invalid renderer storage')
  let characters = 0
  const parsed: Record<string, string> = {}
  for (const [key, item] of entries) {
    if (typeof item !== 'string' || key === RENDERER_STORAGE_CARRIED_KEY)
      throw new Error('invalid renderer storage')
    characters += key.length + item.length
    if (characters > MAX_CHARACTERS) throw new Error('invalid renderer storage')
    parsed[key] = item
  }
  return parsed
}

/** A delta message, or a throw when it is not one this shell can read. */
function parseRendererStorageDelta(value: unknown): RendererStorageDelta {
  const delta = value as Partial<RendererStorageDelta> | null
  if (
    typeof delta !== 'object' ||
    delta === null ||
    typeof delta.version !== 'number' ||
    typeof delta.baseRevision !== 'string' ||
    !Array.isArray(delta.remove) ||
    delta.remove.length > MAX_ENTRIES ||
    delta.remove.some((key) => typeof key !== 'string')
  )
    throw new Error('invalid renderer storage')
  return { ...delta, set: parseRendererStorageEntries(delta.set) } as RendererStorageDelta
}

function readSnapshot(path: string): Snapshot | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<Snapshot> | null
    if (value?.version !== 1 || typeof value.origin !== 'string') return undefined
    if (value.appliedAt !== undefined && !Number.isFinite(value.appliedAt)) return undefined
    if (value.revision !== undefined && typeof value.revision !== 'string') return undefined
    return { ...value, entries: parseRendererStorageEntries(value.entries) } as Snapshot
  } catch {
    return undefined
  }
}

/**
 * Saves the window's entries for the system-webview build: the whole store (`entries`), or the
 * keys changed since a revision this shell answered (`delta`). Answers whether this shell wants
 * snapshots at all, so the renderer stops sending them when it does not, and the revision the next
 * delta builds on.
 */
export function saveRendererStorageSnapshot(
  input: Readonly<{
    stateDir: string
    platform: string
    renderer: DesktopRenderer
    origin: string
    entries?: unknown
    delta?: unknown
  }>
): RendererStorageAnswer {
  if (!wantsRendererStorageSnapshot(input.platform, input.renderer)) return { wanted: false }
  const path = join(input.stateDir, RENDERER_STORAGE_SNAPSHOT_FILE)
  let entries: Record<string, string>
  if (input.delta === undefined) entries = parseRendererStorageEntries(input.entries)
  else {
    const delta = parseRendererStorageDelta(input.delta)
    const saved = readSnapshot(path)
    if (
      delta.version !== RENDERER_STORAGE_DELTA_VERSION ||
      !saved?.revision ||
      saved.revision !== delta.baseRevision ||
      saved.origin !== input.origin
    )
      return { wanted: true, resync: true }
    const merged: Record<string, string> = { ...saved.entries }
    for (const key of delta.remove) delete merged[key]
    Object.assign(merged, delta.set)
    if (delta.remove.length === 0 && Object.keys(delta.set).length === 0)
      return { wanted: true, revision: saved.revision, delta: RENDERER_STORAGE_DELTA_VERSION }
    entries = parseRendererStorageEntries(merged)
  }
  const revision = randomUUID()
  const snapshot: Snapshot = { version: 1, origin: input.origin, entries, revision }
  writeFileAtomicSync(path, JSON.stringify(snapshot))
  return { wanted: true, revision, delta: RENDERER_STORAGE_DELTA_VERSION }
}

/** JSON that stays inert inside an inline script. */
function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll(' ', '\\u2028')
    .replaceAll(' ', '\\u2029')
}

/**
 * The window preload that applies a saved snapshot, or null when there is none to apply. Only a
 * system-webview window applies one; the first time it does, the snapshot is marked, and a week
 * later it is removed, unless only one start has offered it. It never throws. The script fills only keys the store lacks, only on the snapshot's origin
 * and top frame, and only until the carried marker is set.
 */
export function rendererStorageCarryOverPreload(
  input: Readonly<{ stateDir: string; renderer: DesktopRenderer; now?: number }>
): string | null {
  if (input.renderer === 'cef') return null
  const path = join(input.stateDir, RENDERER_STORAGE_SNAPSHOT_FILE)
  const snapshot = readSnapshot(path)
  if (!snapshot) return null
  const now = input.now ?? Date.now()
  try {
    if (
      snapshot.appliedAt !== undefined &&
      snapshot.offeredAgain &&
      now - snapshot.appliedAt > KEEP_AFTER_APPLY_MS
    ) {
      rmSync(path, { force: true })
      return null
    }
    if (snapshot.appliedAt === undefined)
      writeFileAtomicSync(path, JSON.stringify({ ...snapshot, appliedAt: now }))
    else if (!snapshot.offeredAgain)
      writeFileAtomicSync(path, JSON.stringify({ ...snapshot, offeredAgain: true }))
  } catch {
    // The window still opens; the snapshot is applied again, and only once, on the next launch.
  }
  return (
    '(function(){try{' +
    `if(window.top!==window||location.origin!==${scriptJson(snapshot.origin)})return;` +
    `var s=window.localStorage,m=${scriptJson(RENDERER_STORAGE_CARRIED_KEY)};` +
    `var e=${scriptJson(snapshot.entries)},o=${scriptJson(ACCOUNT_STORAGE_OWNER_KEY)};` +
    // Each key is carried at most once: signing out deletes the account's keys, and they must not
    // come back for whoever signs in next. The marker names the keys still to carry.
    'var v=s.getItem(m),t;' +
    'if(v===null){t=Object.keys(e).filter(function(k){return s.getItem(k)===null});' +
    's.setItem(m,JSON.stringify(t))}else{t=JSON.parse(v);if(!Array.isArray(t))return;' +
    "if(s.getItem(o)!==(e[o]===undefined?null:e[o])){s.setItem(m,'1');return}}" +
    // A value the new store refuses (its quota is smaller) must not hold back the others: it is
    // tried again on later launches, while the store is still the same account's.
    't=t.filter(function(k){if(typeof e[k]!=="string"||s.getItem(k)!==null)return false;' +
    'try{s.setItem(k,e[k]);return false}catch(_){return true}});' +
    "s.setItem(m,t.length?JSON.stringify(t):'1')}catch(_){}})()"
  )
}

/**
 * The window option that carries the snapshot: Electrobun's `BrowserWindow` passes `preload` to
 * its view as a main-frame user script. Spread into the options, because framework 0.55.4's
 * ambient Electrobun types do not list `preload` yet.
 */
export function rendererStorageCarryOverWindowOptions(
  input: Readonly<{ stateDir: string; renderer: DesktopRenderer; now?: number }>
): { preload?: string } {
  const preload = rendererStorageCarryOverPreload(input)
  return preload === null ? {} : { preload }
}
