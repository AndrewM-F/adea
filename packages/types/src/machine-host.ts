/*
 * Machines and the folders on them, as every surface names them: the kinds a person picks, a safe
 * nickname, and the host id a folder (and a session in it) records. Small and free of the Dev
 * Runtime registry, so a sidebar can import it eagerly; `dev-runtime` re-exports all of it.
 */

/** IDs observed from the owning Herdr Core and authenticated Adea direct pairing. */
export const isHerdrCoreId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{32}$/.test(value)

export const isAdeaHostKeySha256 = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

/** What kind of computer a machine is, as the person describes it; it picks the icon. */
export const MACHINE_KINDS = ['this-computer', 'laptop', 'desktop', 'server', 'cloud'] as const
export type MachineKind = (typeof MACHINE_KINDS)[number]

/** The longest nickname a machine keeps. */
export const MACHINE_NICKNAME_MAX = 64

/**
 * A machine label safe to show next to others: control, format (bidi) and line or paragraph
 * separator characters are removed, runs of whitespace become one space, and it is cut to 64
 * characters, so one machine cannot disguise itself as another. Undefined when nothing is left.
 *
 * Ported from Orca's sanitizeDeviceLabel (https://github.com/stablyai/orca,
 * src/shared/remote-runtime/pairing/device-key-proof.ts at
 * d219a087441e7bf0f339d558561082fb8d5cfa54), MIT License, Copyright (c) 2026 Lovecast Inc.
 * Changes: undefined instead of a fallback label.
 */
export function sanitizeMachineLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const cleaned = value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MACHINE_NICKNAME_MAX)
  return cleaned.length > 0 ? cleaned : undefined
}

/**
 * Which machine a folder (and a session in it) lives on, as the runtime that names it sees it:
 * `local` is that runtime's own computer, `ssh:<name>` one of its SSH machines, `direct:<id>` a
 * machine it paired directly, and `device:<runtimeNodeId>` an account device. The name or id
 * after the colon is URI-encoded, so a host id never holds a second colon-delimited part by
 * accident.
 *
 * The scheme follows Orca's ExecutionHostId (https://github.com/stablyai/orca,
 * src/shared/execution-host/execution-host.ts at d219a087441e7bf0f339d558561082fb8d5cfa54), MIT
 * License, Copyright (c) 2026 Lovecast Inc. Changes: Adea's direct and device kinds instead of
 * Orca's runtime kind.
 */
export type FolderHostId = 'local' | `ssh:${string}` | `direct:${string}` | `device:${string}`
export type FolderHostKind = 'local' | 'ssh' | 'direct' | 'device'
export type ParsedFolderHostId =
  | Readonly<{ kind: 'local' }>
  | Readonly<{ kind: 'ssh' | 'direct' | 'device'; id: string }>

export const LOCAL_FOLDER_HOST_ID = 'local' satisfies FolderHostId
/** The longest host id a record keeps. */
export const FOLDER_HOST_ID_MAX = 300

export function sshFolderHostId(name: string): FolderHostId {
  return `ssh:${encodeURIComponent(name)}`
}

export function directFolderHostId(id: string): FolderHostId {
  return `direct:${encodeURIComponent(id)}`
}

export function deviceFolderHostId(runtimeNodeId: string): FolderHostId {
  return `device:${encodeURIComponent(runtimeNodeId)}`
}

/** The host id's kind and (decoded) name or id; undefined for anything that is not one. */
export function parseFolderHostId(value: unknown): ParsedFolderHostId | undefined {
  if (typeof value !== 'string' || value.length > FOLDER_HOST_ID_MAX) return undefined
  if (value === LOCAL_FOLDER_HOST_ID) return { kind: 'local' }
  const colon = value.indexOf(':')
  if (colon < 0) return undefined
  const kind = value.slice(0, colon)
  if (kind !== 'ssh' && kind !== 'direct' && kind !== 'device') return undefined
  const encoded = value.slice(colon + 1)
  // One canonical spelling per host: what the builders above produce, nothing else.
  let id: string
  try {
    id = decodeURIComponent(encoded)
  } catch {
    return undefined
  }
  if (id.length === 0 || encodeURIComponent(id) !== encoded) return undefined
  if (/[\p{Cc}\p{Cf}]/u.test(id)) return undefined
  return { kind, id }
}

export function isFolderHostId(value: unknown): value is FolderHostId {
  return parseFolderHostId(value) !== undefined
}

/**
 * A stored host id as a viewer on `viewerRuntimeNodeId` reads it: the viewer's own device is
 * `local`. Every other id is returned as it is.
 */
export function folderHostForViewer(
  hostId: FolderHostId,
  viewerRuntimeNodeId: string
): FolderHostId {
  return hostId === deviceFolderHostId(viewerRuntimeNodeId) ? LOCAL_FOLDER_HOST_ID : hostId
}
