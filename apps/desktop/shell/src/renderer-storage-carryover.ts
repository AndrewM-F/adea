// Carries the window's `localStorage` from the CEF profile to the system webview when macOS or
// Windows changes renderer (docs/decisions/0006, "Renderer change (2026-11-25)"). The two engines
// keep separate website data, so the device preferences the UI keeps in `localStorage` (the rail,
// editor, terminal toolbar, shortcuts, sound) would otherwise reset on the first system-webview
// launch.
//
// A CEF build saves a snapshot through the bridge (`renderer_storage_snapshot`). The first
// system-webview build passes it to the window as a main-frame preload, which fills the keys the
// new store does not have yet, once. The snapshot never travels over the loopback server, so no
// other local process can read it there, and it is removed a week after it was first applied.
// IndexedDB (relay sessions, queued relay commands) is not carried: its keys are non-extractable,
// and the relay pairs again.
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { writeFileAtomicSync } from './atomic-file'
import type { DesktopRenderer } from '@adea-ai/app-framework/renderer-profile'

export const RENDERER_STORAGE_SNAPSHOT_FILE = 'renderer-local-storage.json'
/** Set in the new store once the snapshot has been applied there. */
export const RENDERER_STORAGE_CARRIED_KEY = 'adea.renderer-storage-carried-over'

const MAX_ENTRIES = 2000
/** Characters across keys and values: Chromium's per-origin `localStorage` quota. */
const MAX_CHARACTERS = 5 * 1024 * 1024
const KEEP_AFTER_APPLY_MS = 7 * 24 * 60 * 60 * 1000

type Snapshot = Readonly<{
  version: 1
  origin: string
  entries: Readonly<Record<string, string>>
  appliedAt?: number
}>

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

function readSnapshot(path: string): Snapshot | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<Snapshot> | null
    if (value?.version !== 1 || typeof value.origin !== 'string') return undefined
    if (value.appliedAt !== undefined && !Number.isFinite(value.appliedAt)) return undefined
    return { ...value, entries: parseRendererStorageEntries(value.entries) } as Snapshot
  } catch {
    return undefined
  }
}

/**
 * Saves the window's entries for the system-webview build. Answers whether this shell wants
 * snapshots at all, so the renderer stops sending them when it does not.
 */
export function saveRendererStorageSnapshot(
  input: Readonly<{
    stateDir: string
    platform: string
    renderer: DesktopRenderer
    origin: string
    entries: unknown
  }>
): { wanted: boolean } {
  if (!wantsRendererStorageSnapshot(input.platform, input.renderer)) return { wanted: false }
  const snapshot: Snapshot = {
    version: 1,
    origin: input.origin,
    entries: parseRendererStorageEntries(input.entries),
  }
  writeFileAtomicSync(
    join(input.stateDir, RENDERER_STORAGE_SNAPSHOT_FILE),
    JSON.stringify(snapshot)
  )
  return { wanted: true }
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
 * later it is removed. It never throws. The script fills only keys the store lacks, only on the snapshot's origin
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
    if (snapshot.appliedAt !== undefined && now - snapshot.appliedAt > KEEP_AFTER_APPLY_MS) {
      rmSync(path, { force: true })
      return null
    }
    if (snapshot.appliedAt === undefined)
      writeFileAtomicSync(path, JSON.stringify({ ...snapshot, appliedAt: now }))
  } catch {
    // The window still opens; the snapshot is applied again, and only once, on the next launch.
  }
  return (
    '(function(){try{' +
    `if(window.top!==window||location.origin!==${scriptJson(snapshot.origin)})return;` +
    `var s=window.localStorage,m=${scriptJson(RENDERER_STORAGE_CARRIED_KEY)};` +
    'if(s.getItem(m)!==null)return;' +
    `var e=${scriptJson(snapshot.entries)};` +
    'for(var k in e)if(Object.prototype.hasOwnProperty.call(e,k)&&s.getItem(k)===null)s.setItem(k,e[k]);' +
    "s.setItem(m,'1')}catch(_){}})()"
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
