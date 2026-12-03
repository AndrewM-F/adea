// The manager devices' side of the workspace content key (CK). Conversation content is stored by
// Adea only as ciphertext under CK; a manager device makes each CK version, wraps it to every
// approved session and device in the keyring, and publishes the wraps through Adea, which can
// neither open a wrap nor make one. Any manager may do this: it opens the wraps addressed to its own
// keyring key to get each version back, and a new version is a random key. A revocation, and every
// 30 days, starts a new version that the revoked key never receives; Adea keeps the first manager's
// new version and refuses a second one under the same number (`?creates=`).
//
// A machine with no account (direct-content-keys.ts) still derives its versions from its own
// content-key root, since it alone signs its keyring.
import { hkdfSync } from 'node:crypto'
import { readFileSync } from 'node:fs'

import {
  contentKeyRecipients,
  contentKeyWrapSigners,
  CONTENT_KEY_BYTES,
  ContentKeyWrapSchema,
  generateContentKey,
  unwrapContentKeyBytes,
  wrapContentKey,
  type ContentKeyWrap,
} from '@adea-ai/runtime-gateway-protocol/content-key'
import type {
  AuthorizedSenderKeyring,
  PinnedPrimarySigningKey,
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
  /**
   * On the genesis device, the newest version it derived from its content-key root before any
   * manager could start one; it can derive those again when no wrap is left. 0 elsewhere.
   */
  derivedThrough?: number
}>

export type ContentKeyPublication = 'published' | 'unchanged' | 'refused'

/** A new content key version, announced once its state is saved and Adea kept its wraps. */
export type ContentKeyRotation = Readonly<{
  ckv: number
  previousCkv: number | null
  revokedKeyIds: readonly string[]
}>

/**
 * One version derived from this device's content-key root: the versions of a machine with no
 * account (direct-content-keys.ts), and those an account's genesis device made before any manager
 * could start one.
 */
export function derivedContentKey(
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

/** How many times a manager starts over when another manager published a version first. */
const CREATE_ATTEMPTS = 3

/**
 * On a manager device: wraps every kept content key version to each recipient this device has not
 * given it yet, starting a new version first when a key was revoked or the newest version is 30
 * days old, and publishes the wraps through Adea.
 *
 * Each version comes from the wraps addressed to this device's own keyring key, signed by a manager
 * (`contentKeyWrapSigners`), so it never derives or stores a key. A new version is random, and Adea
 * keeps it only when no manager started that number first; on that refusal this device reads the
 * other manager's version and wraps it instead. The state, which names versions and key ids and no
 * secret, is saved only after Adea kept the wraps, so a failed publication is retried in full, and
 * `onRotated` hears of a new version only then.
 *
 * A revocation this device has not seen yet starts a new version unless the newest one was made at
 * the revision of that revocation or later (its wraps say so), which means another manager started
 * it then. The manager that signs a revocation always sees it first, so it starts that version
 * itself.
 */
export async function publishContentKeyWraps(
  input: Readonly<{
    cloudOrigin: string
    workspaceId: string
    headers: Record<string, string>
    identity: Pick<PiDeviceIdentity, 'relaySecrets' | 'contentKeySeed'>
    keyring: AuthorizedSenderKeyring
    signer: RelaySigningKeyPair
    /** The genesis key this device pinned when it paired. */
    pinned: PinnedPrimarySigningKey
    statePath: string
    now?: () => Date
    fetchImpl?: typeof fetch
    onRotated?: (rotation: ContentKeyRotation) => void | Promise<void>
  }>
): Promise<ContentKeyPublication> {
  for (let attempt = 0; attempt < CREATE_ATTEMPTS; attempt += 1) {
    const result = await publishOnce(input)
    if (result !== 'taken') return result
  }
  return 'refused'
}

/**
 * A version this device can wrap. `createdInRevision` is the keyring revision it was made at, as
 * every wrap of it carries it (version 2 keyrings only); undefined for an older version.
 */
type OwnVersion = Readonly<{ raw: Uint8Array; wrappedAt: string; createdInRevision?: number }>

async function publishOnce(
  input: Parameters<typeof publishContentKeyWraps>[0]
): Promise<ContentKeyPublication | 'taken'> {
  const now = input.now?.() ?? new Date()
  const own = await ownContentKeys(input)
  if (own === 'refused') return 'refused'
  try {
    const read = readState(input.statePath)
    const stored = typeof read === 'string' ? undefined : read
    // A state from before managers is the genesis device's, and named versions it derived.
    const genesis = input.signer.keyId === input.pinned.keyId
    const derivedThrough = stored?.derivedThrough ?? (stored && genesis ? stored.ckv : 0)
    // Those it derives again: no manager wrapped them to it, since it made them alone.
    if (genesis)
      for (let ckv = 1; ckv <= derivedThrough; ckv += 1)
        if (!own.has(ckv))
          own.set(ckv, {
            raw: derivedContentKey(input.identity, input.keyring.workspaceId, ckv).raw,
            wrappedAt: stored!.rotatedAt,
          })
    const newest = Math.max(0, ...own.keys())
    const revoked = input.keyring.entries.filter((entry) => entry.revokedAt !== undefined)
    // The newest version as this device knows it: its own record when it made or wrapped it, else
    // what its wraps say. A key revoked at the revision the version was made at, or before, never
    // received it; any later revocation needs a new version. Under several managers wrap times are
    // never compared with revocation times: another manager's clock, or a backdated revocation,
    // would decide. Only a version made before version 2 keyrings, which carries no revision, is
    // compared by time, and only with revocations from then (the genesis device's own clock, as it
    // alone signed both); any revocation since needs a new version.
    const createdIn = newest === 0 ? undefined : own.get(newest)!.createdInRevision
    const known: ContentKeyState | undefined =
      newest === 0
        ? undefined
        : stored?.ckv === newest
          ? { ...stored, derivedThrough }
          : {
              ckv: newest,
              rotatedAt: own.get(newest)!.wrappedAt,
              revokedKeyIds: revoked
                .filter((entry) =>
                  createdIn === undefined
                    ? entry.revokedInRevision === undefined &&
                      Date.parse(entry.revokedAt!) <= Date.parse(own.get(newest)!.wrappedAt)
                    : entry.revokedInRevision === undefined || entry.revokedInRevision <= createdIn
                )
                .map((entry) => entry.senderKeyId),
              wrapped: {},
              derivedThrough,
            }
    const rotate =
      !known ||
      revoked.some((entry) => !known.revokedKeyIds.includes(entry.senderKeyId)) ||
      now.getTime() - Date.parse(known.rotatedAt) >= CONTENT_KEY_ROTATION_MS
    const created = rotate ? await generateContentKey(newest + 1) : undefined
    if (created)
      own.set(created.ckv, {
        raw: created.raw,
        wrappedAt: now.toISOString(),
        ...(input.keyring.keyringVersion === 2
          ? { createdInRevision: input.keyring.revision }
          : {}),
      })
    const state: ContentKeyState = created
      ? {
          ckv: created.ckv,
          rotatedAt: now.toISOString(),
          revokedKeyIds: revoked.map((entry) => entry.senderKeyId),
          wrapped: known?.wrapped ?? {},
          derivedThrough,
        }
      : known!
    const versions = keptContentKeyVersions(state.ckv).filter((ckv) => own.has(ckv))
    const wraps: ContentKeyWrap[] = []
    const wrapped: Record<string, readonly number[]> = {}
    for (const recipient of contentKeyRecipients(input.keyring)) {
      const received = state.wrapped[recipient.senderKeyId] ?? []
      for (const ckv of versions.filter((version) => !received.includes(version)))
        wraps.push(
          await wrapContentKey({
            contentKey: { ckv, raw: own.get(ckv)!.raw },
            keyring: input.keyring,
            recipientKeyId: recipient.senderKeyId,
            signer: input.signer,
            now,
            ...createdInRevisionOf(own.get(ckv)!, input.keyring),
          })
        )
      wrapped[recipient.senderKeyId] = versions
    }
    const next = { ...state, wrapped }
    const saved = async () => {
      writeState(input.statePath, next)
      if (created)
        await input.onRotated?.({
          ckv: created.ckv,
          previousCkv: newest === 0 ? null : newest,
          revokedKeyIds: next.revokedKeyIds,
        })
    }
    if (wraps.length === 0) {
      if (
        !created &&
        (stored?.ckv !== next.ckv ||
          stored.rotatedAt !== next.rotatedAt ||
          stored.derivedThrough !== next.derivedThrough)
      )
        writeState(input.statePath, next)
      return 'unchanged'
    }
    const kept = await putWraps(input, wraps, created?.ckv)
    if (kept !== 'kept') return kept
    await saved()
    return 'published'
  } finally {
    for (const version of own.values()) version.raw.fill(0)
  }
}

/** The revision a version was made at, as every wrap of it carries it; only in version 2. */
function createdInRevisionOf(version: OwnVersion, keyring: AuthorizedSenderKeyring) {
  return keyring.keyringVersion === 2 && version.createdInRevision !== undefined
    ? { createdInRevision: version.createdInRevision }
    : {}
}

/** The versions this device can wrap: those in the wraps a manager made for its own key. */
async function ownContentKeys(
  input: Parameters<typeof publishContentKeyWraps>[0]
): Promise<Map<number, OwnVersion> | 'refused'> {
  let response: Response
  try {
    response = await cloudFetch(input.fetchImpl)(
      `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/content-keys/${encodeURIComponent(input.signer.keyId)}`,
      { method: 'GET', headers: input.headers }
    )
  } catch {
    return 'refused'
  }
  if (!response.ok) return 'refused'
  const answer = (await response.json().catch(() => null)) as { wraps?: unknown } | null
  const signers = contentKeyWrapSigners(input.keyring, input.pinned)
  const own = new Map<number, OwnVersion>()
  // The versions whose kept wrap a former manager signed: a current manager's replaces it.
  const fromFormer = new Set<number>()
  for (const wrap of Array.isArray(answer?.wraps) ? answer.wraps : []) {
    try {
      // A former manager's wrap opens only when it made it while it managed.
      const opened = await unwrapContentKeyBytes({
        wrap,
        signers,
        workspaceId: input.keyring.workspaceId,
        recipientKeyId: input.signer.keyId,
        encryptionPrivateKey: input.identity.relaySecrets.encryptionPrivateKey,
      })
      const wrappedAt = ContentKeyWrapSchema.parse(wrap).wrappedAt
      const former =
        signers.find((signer) => signer.keyId === opened.signerKeyId)?.terms !== undefined
      const earlier = own.get(opened.ckv)
      // A current manager's wrap of a version is taken over a former manager's, whose revision
      // is its own claim; among equals, the earliest.
      const keepEarlier =
        earlier !== undefined &&
        (fromFormer.has(opened.ckv) === former
          ? earlier.wrappedAt <= wrappedAt
          : !fromFormer.has(opened.ckv))
      if (keepEarlier) opened.raw.fill(0)
      else {
        earlier?.raw.fill(0)
        if (former) fromFormer.add(opened.ckv)
        else fromFormer.delete(opened.ckv)
        own.set(opened.ckv, {
          raw: opened.raw,
          wrappedAt,
          ...(opened.createdInRevision === undefined
            ? {}
            : { createdInRevision: opened.createdInRevision }),
        })
      }
    } catch {
      // Not a manager's wrap for this device; never a key to hand on.
    }
  }
  return own
}

async function putWraps(
  input: Parameters<typeof publishContentKeyWraps>[0],
  wraps: readonly ContentKeyWrap[],
  creates: number | undefined
): Promise<'kept' | 'taken' | 'refused'> {
  let response: Response
  try {
    response = await cloudFetch(input.fetchImpl)(
      `${input.cloudOrigin}/api/v1/workspaces/${input.workspaceId}/relay/content-keys${creates === undefined ? '' : `?creates=${creates}`}`,
      { method: 'PUT', headers: input.headers, body: JSON.stringify({ wraps }) }
    )
  } catch {
    return 'refused'
  }
  if (response.status === 409 && creates !== undefined) {
    const code = ((await response.json().catch(() => null)) as { code?: unknown } | null)?.code
    if (code === 'RELAY_CONTENT_KEY_VERSION_TAKEN') return 'taken'
  }
  return response.ok ? 'kept' : 'refused'
}

/** The content-key state file beside the keyring; it holds versions and key ids, no secret. */
export function contentKeyStatePath(keyringPath: string): string {
  return `${keyringPath}.content-keys.json`
}

/** The newest content key version this device made or wrapped, from its state file. */
export function currentContentKeyVersion(statePath: string): number | undefined {
  const state = readState(statePath)
  return typeof state === 'string' ? undefined : state.ckv
}

/**
 * The versions the genesis device derived from its content-key root before managers (0 when none,
 * or on any other device), so it can still open them after the relay stopped keeping their wraps.
 */
export function derivedContentKeyVersions(statePath: string): number {
  const state = readState(statePath)
  if (typeof state === 'string') return 0
  return state.derivedThrough ?? state.ckv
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
  const { ckv, rotatedAt, revokedKeyIds, wrapped, derivedThrough } = value as Record<
    string,
    unknown
  >
  if (!isVersion(ckv)) return undefined
  if (derivedThrough !== undefined && derivedThrough !== 0 && !isVersion(derivedThrough))
    return undefined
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
    ...(derivedThrough === undefined ? {} : { derivedThrough: derivedThrough as number }),
  }
}

function writeState(path: string, state: ContentKeyState): void {
  writeFileDurably(path, `${JSON.stringify(state)}\n`)
}
