import {
  isWorkspaceAccent,
  isWorkspaceLogoIconKey,
  isWorkspaceLogoImage,
  type WorkspaceLogo,
  type WorkspaceSummary,
  type WorkspaceUpdate,
} from '@adea-ai/types'
import { createSignal } from 'solid-js'

import { keepDamagedCopy } from './damaged-copy'

/** Where this device keeps the look it gave its own Home workspace. */
export const deviceLocalWorkspaceStorageKey = 'adea:device-local-workspace:v1'

const NAME_LIMIT = 80

type Identity = Partial<Pick<WorkspaceSummary, 'accent' | 'logo' | 'name' | 'scene'>>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeLogo(value: unknown): WorkspaceLogo | undefined {
  if (!isRecord(value)) return undefined
  if (value.kind === 'home' || value.kind === 'box' || value.kind === 'monogram')
    return { kind: value.kind }
  if (value.kind === 'icon' && isWorkspaceLogoIconKey(value.value))
    return { kind: 'icon', value: value.value }
  if (value.kind === 'image' && isWorkspaceLogoImage(value.value))
    return { kind: 'image', value: value.value }
  if (value.kind === 'emoji' && typeof value.value === 'string' && value.value.length <= 16)
    return { kind: 'emoji', value: value.value }
  return undefined
}

/** Keeps only the fields that are valid; a damaged record never reaches the screen. */
function sanitize(value: unknown): Identity {
  if (!isRecord(value)) return {}
  const identity: Identity = {}
  if (typeof value.name === 'string') {
    const name = value.name.trim()
    if (name && name.length <= NAME_LIMIT) identity.name = name
  }
  if (value.scene === 'home' || value.scene === 'work') identity.scene = value.scene
  if (value.accent === null) identity.accent = null
  else if (isWorkspaceAccent(value.accent)) identity.accent = value.accent
  const logo = sanitizeLogo(value.logo)
  if (logo) identity.logo = logo
  return identity
}

type Saved = Readonly<{ identities?: Record<string, Identity>; whole: boolean }>

/** What storage holds, and whether all of it reads; undefined when storage does not answer. */
function readAll(storage: Storage | undefined): Saved | undefined {
  let raw: string | null | undefined
  try {
    raw = storage?.getItem(deviceLocalWorkspaceStorageKey)
  } catch {
    return undefined
  }
  if (!raw) return { identities: {}, whole: true }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return { whole: false }
    const identities = Object.fromEntries(
      Object.entries(parsed).map(([id, value]) => [id, sanitize(value)])
    )
    return {
      identities,
      whole: JSON.stringify(identities).length === JSON.stringify(parsed).length,
    }
  } catch {
    return { whole: false }
  }
}

/**
 * The name, mark, accent and Virtual world of a workspace that lives only on this device. They
 * are saved on the device itself, so a Mac with no account and no network can still make Home
 * its own. The hosted record is never involved.
 */
export function createDeviceLocalIdentity(
  storage: Storage | undefined = typeof window === 'undefined' ? undefined : safeStorage()
) {
  // What was last saved here, for when storage cannot be read: the signal's read lags its write
  // until the flush, so two updates in one turn would otherwise drop the first.
  let saved = readAll(storage)?.identities ?? {}
  const [identities, setIdentities] = createSignal(saved)
  return {
    /** The workspace as this device has customized it. Reactive. */
    apply(workspace: WorkspaceSummary): WorkspaceSummary {
      const identity = identities()[workspace.id]
      const applied = identity ? { ...workspace, ...identity } : workspace
      // Home's default mark is the house. A saved `box` or `monogram` can only be an older
      // build's default (picking the box in Settings saves it as an icon), so it draws the house.
      return applied.isPersonal && (applied.logo.kind === 'box' || applied.logo.kind === 'monogram')
        ? { ...applied, logo: { kind: 'home' } }
        : applied
    },
    /** Saves a change for one workspace; a storage failure rejects so the panel can say so. */
    async update(workspaceId: string, update: WorkspaceUpdate): Promise<void> {
      const changes = sanitize(update)
      if (Object.keys(changes).length === 0) throw new Error('Nothing valid to save')
      // Another window may have saved since, so the change goes on top of what storage holds.
      const stored = storage ? readAll(storage) : undefined
      if (stored && !stored.whole) keepDamagedCopy(storage, deviceLocalWorkspaceStorageKey)
      const base = stored?.identities ?? saved
      const next = { ...base, [workspaceId]: { ...base[workspaceId], ...changes } }
      if (storage) storage.setItem(deviceLocalWorkspaceStorageKey, JSON.stringify(next))
      saved = next
      setIdentities(next)
    },
    /** Shows what another window saved. */
    refresh(): void {
      saved = readAll(storage)?.identities ?? saved
      setIdentities(saved)
    },
  }
}

function safeStorage(): Storage | undefined {
  try {
    return window.localStorage
  } catch {
    return undefined
  }
}

/** The one store the app shares. */
export const deviceLocalIdentity = createDeviceLocalIdentity()
if (typeof window !== 'undefined')
  window.addEventListener('storage', (event) => {
    if (event.key === deviceLocalWorkspaceStorageKey || event.key === null)
      deviceLocalIdentity.refresh()
  })
