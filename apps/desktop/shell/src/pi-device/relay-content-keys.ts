// The primary device's side of the workspace content key (CK). Conversation content is stored by
// Adea only as ciphertext under CK; this device makes each CK version, wraps it to every approved
// session and device in the keyring, and publishes the wraps through Adea, which can neither open a
// wrap nor make one. Each version is an HKDF expansion of the device's content-key root, so no key
// is ever written to disk. A revocation, and every 30 days, starts a new version that the revoked
// key never receives.
import { hkdfSync } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'

import {
  contentKeyRecipients,
  CONTENT_KEY_BYTES,
  wrapContentKey,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import type {
  AuthorizedSenderKeyring,
  RelaySigningKeyPair,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import type { PiDeviceIdentity } from './identity'

/** How long one content key version is used before the next one starts. */
export const CONTENT_KEY_ROTATION_MS = 30 * 24 * 60 * 60_000
/** Versions the relay keeps for each recipient, so a new session can read recent history. */
const KEPT_VERSIONS = 8

type ContentKeyState = Readonly<{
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
 * Wraps every content key version a recipient has not received yet, rotating first when a key was
 * revoked or the current version is 30 days old, and publishes the new wraps through Adea. The
 * state is saved only after Adea kept them, so a failed publication is retried in full, and
 * `onRotated` hears of a new version only then.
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
  const stored = readState(input.statePath)
  const revoked = input.keyring.entries
    .filter((entry) => entry.revokedAt !== undefined)
    .map((entry) => entry.senderKeyId)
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
  const versions: number[] = []
  for (let ckv = Math.max(1, state.ckv - KEPT_VERSIONS + 1); ckv <= state.ckv; ckv += 1)
    versions.push(ckv)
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
    response = await (input.fetchImpl ?? fetch)(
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

/**
 * The version this primary device seals with now. The state records a version only once Adea
 * kept its wraps, so every approved session can open what it seals. Undefined until then.
 */
export function currentPrimaryContentKey(
  identity: Pick<PiDeviceIdentity, 'contentKeySeed'>,
  workspaceId: string,
  statePath: string
): Readonly<{ ckv: number; raw: Uint8Array }> | undefined {
  const state = readState(statePath)
  return state ? primaryContentKey(identity, workspaceId, state.ckv) : undefined
}

/** The content-key state file beside the keyring; it holds versions and key ids, no secret. */
export function contentKeyStatePath(keyringPath: string): string {
  return `${keyringPath}.content-keys.json`
}

function readState(path: string): ContentKeyState | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as ContentKeyState
    return Number.isSafeInteger(value.ckv) && value.ckv > 0 ? value : undefined
  } catch {
    return undefined
  }
}

function writeState(path: string, state: ContentKeyState): void {
  writeFileSync(path, `${JSON.stringify(state)}\n`, { mode: 0o600 })
}
