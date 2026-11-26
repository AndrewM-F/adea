// The primary device's side of the workspace content key (CK). Conversation content is stored by
// Adea only as ciphertext under CK; this device makes each CK version, wraps it to every approved
// session and device in the keyring, and publishes the wraps through Adea, which can neither open a
// wrap nor make one. Each version is an HKDF expansion of the device's content-key root, so no key
// is ever written to disk. A revocation, and every 30 days, starts a new version that the revoked
// key never receives.
import { hkdfSync } from 'node:crypto'
import { readFileSync } from 'node:fs'

import {
  contentKeyRecipients,
  CONTENT_KEY_BYTES,
  wrapContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import type {
  AuthorizedSenderKeyring,
  RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { cloudFetch } from '../cloud-fetch'
import { writeFileDurably } from '../durable-file'
import type { PiDeviceIdentity } from './identity'

/** How long one content key version is used before the next one starts. */
export const CONTENT_KEY_ROTATION_MS = 30 * 24 * 60 * 60_000
/** Versions the relay keeps for each recipient, so a new session can read recent history. */
const KEPT_VERSIONS = 8

export type ContentKeyState = Readonly<{
  ckv: number
  rotatedAt: string
  /** Revoked keys the current version already excludes. */
  revokedKeyIds: readonly string[]
  /** The versions each recipient already received. */
  wrapped: Readonly<Record<string, readonly number[]>>
}>

export type ContentKeyPublication = 'published' | 'unchanged' | 'refused'

/** A new content key version, announced once its state is saved and Adea kept its wraps. */
export type ContentKeyRotation = Readonly<{
  ckv: number
  previousCkv: number | null
  revokedKeyIds: readonly string[]
}>

/** One version of this device's content key for a workspace. */
export function primaryContentKey(
  identity: Pick<PiDeviceIdentity, 'contentKeySeed'>,
  workspaceId: string,
  ckv: number
): Readonly<{ ckv: number; raw: Uint8Array }> {
  const raw = hkdfSync(
    'sha256',
    Buffer.from(identity.contentKeySeed, 'base64url'),
    Buffer.alloc(0),
    `adea-content-key:${workspaceId}:${ckv}`,
    CONTENT_KEY_BYTES
  )
  return { ckv, raw: new Uint8Array(raw) }
}

/**
 * The content key state for this keyring: a new version when a key was newly revoked or the
 * current version is 30 days old, else the stored one. Nothing is written here.
 *
 * Versions are derived from the seed, so restarting the counter would hand out again a version a
 * revoked key already holds. When the state file is missing or damaged and the keyring already
 * revoked a key, the answer is `refused` instead of starting over at version 1. With no revocation
 * every holder of an earlier version is still approved, so starting over leaks nothing.
 */
export function advanceContentKeyState(
  statePath: string,
  keyring: AuthorizedSenderKeyring,
  now: Date
):
  | Readonly<{ state: ContentKeyState; stored: ContentKeyState | undefined; rotate: boolean }>
  | 'refused' {
  const read = readState(statePath)
  const revoked = keyring.entries
    .filter((entry) => entry.revokedAt !== undefined)
    .map((entry) => entry.senderKeyId)
  if (typeof read === 'string' && revoked.length > 0) {
    console.warn(`[pi-device] content key state ${read}; refusing to restart its versions`)
    return 'refused'
  }
  const stored = typeof read === 'string' ? undefined : read
  const rotate =
    !stored ||
    revoked.some((keyId) => !stored.revokedKeyIds.includes(keyId)) ||
    now.getTime() - Date.parse(stored.rotatedAt) >= CONTENT_KEY_ROTATION_MS
  const state: ContentKeyState = rotate
    ? {
        ckv: (stored?.ckv ?? 0) + 1,
        rotatedAt: now.toISOString(),
        revokedKeyIds: revoked,
        wrapped: stored?.wrapped ?? {},
      }
    : stored
  return { state, stored, rotate }
}

/** The versions a recipient is given: the newest, and the ones before it that are still kept. */
export function keptContentKeyVersions(ckv: number): number[] {
  const versions: number[] = []
  for (let version = Math.max(1, ckv - KEPT_VERSIONS + 1); version <= ckv; version += 1)
    versions.push(version)
  return versions
}

/** Saves the content key state; it holds versions and key ids, no secret. */
export function saveContentKeyState(path: string, state: ContentKeyState): void {
  writeState(path, state)
}

/**
 * Wraps every content key version a recipient has not received yet, rotating first when a key was
 * revoked or the current version is 30 days old, and publishes the new wraps through Adea. The
 * state is saved only after Adea kept them, so a failed publication is retried in full, and
 * `onRotated` hears of a new version only then. A lost state after a revocation is `refused`
 * (`advanceContentKeyState`).
 */
export async function publishContentKeyWraps(
  input: Readonly<{
    cloudOrigin: string
    workspaceId: string
    headers: Record<string, string>
    identity: Pick<PiDeviceIdentity, 'contentKeySeed'>
    keyring: AuthorizedSenderKeyring
    primary: RelaySigningKeyPair
    statePath: string
    now?: () => Date
    fetchImpl?: typeof fetch
    onRotated?: (rotation: ContentKeyRotation) => void | Promise<void>
  }>
): Promise<ContentKeyPublication> {
  const now = input.now?.() ?? new Date()
  const advanced = advanceContentKeyState(input.statePath, input.keyring, now)
  if (advanced === 'refused') return 'refused'
  const { state, stored, rotate } = advanced
  const versions = keptContentKeyVersions(state.ckv)
  const wraps = []
  const wrapped: Record<string, readonly number[]> = {}
  for (const recipient of contentKeyRecipients(input.keyring)) {
    const received = state.wrapped[recipient.senderKeyId] ?? []
    for (const ckv of versions.filter((version) => !received.includes(version)))
      wraps.push(
        await wrapContentKey({
          contentKey: primaryContentKey(input.identity, input.keyring.workspaceId, ckv),
          keyring: input.keyring,
          recipientKeyId: recipient.senderKeyId,
          primary: input.primary,
          now,
        })
      )
    wrapped[recipient.senderKeyId] = versions
  }
  const next = { ...state, wrapped }
  const saved = async () => {
    writeState(input.statePath, next)
    if (rotate)
      await input.onRotated?.({
        ckv: state.ckv,
        previousCkv: stored?.ckv ?? null,
        revokedKeyIds: state.revokedKeyIds,
      })
  }
  if (wraps.length === 0) {
    if (rotate) await saved()
    return 'unchanged'
  }
  let response: Response
  try {
    response = await cloudFetch(input.fetchImpl)(
      `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/content-keys`,
      { method: 'PUT', headers: input.headers, body: JSON.stringify({ wraps }) }
    )
  } catch {
    return 'refused'
  }
  if (!response.ok) return 'refused'
  await saved()
  return 'published'
}

/** The content-key state file beside the keyring; it holds versions and key ids, no secret. */
export function contentKeyStatePath(keyringPath: string): string {
  return `${keyringPath}.content-keys.json`
}

/** The newest content key version this primary device made, from its state file. */
export function currentContentKeyVersion(statePath: string): number | undefined {
  const state = readState(statePath)
  return typeof state === 'string' ? undefined : state.ckv
}

/** The stored state; `missing` when there is no file, `invalid` when it is damaged. */
function readState(path: string): ContentKeyState | 'missing' | 'invalid' {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid'
  }
  try {
    return parseState(JSON.parse(text)) ?? 'invalid'
  } catch {
    return 'invalid'
  }
}

const isVersion = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function parseState(value: unknown): ContentKeyState | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { ckv, rotatedAt, revokedKeyIds, wrapped } = value as Record<string, unknown>
  if (!isVersion(ckv)) return undefined
  if (typeof rotatedAt !== 'string' || !Number.isFinite(Date.parse(rotatedAt))) return undefined
  if (!Array.isArray(revokedKeyIds) || !revokedKeyIds.every((id) => typeof id === 'string'))
    return undefined
  if (wrapped === null || typeof wrapped !== 'object' || Array.isArray(wrapped)) return undefined
  for (const versions of Object.values(wrapped))
    if (!Array.isArray(versions) || !versions.every(isVersion)) return undefined
  return {
    ckv,
    rotatedAt,
    revokedKeyIds: revokedKeyIds as string[],
    wrapped: wrapped as Record<string, number[]>,
  }
}

function writeState(path: string, state: ContentKeyState): void {
  writeFileDurably(path, `${JSON.stringify(state)}\n`)
}
