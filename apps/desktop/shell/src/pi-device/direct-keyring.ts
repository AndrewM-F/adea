// The keyring a machine with no account signs for the sessions it paired directly
// (`adea serve --listen`, packages/types/src/direct-pair.ts). It is the loopback keyring
// (local-agent/host-session.ts: this machine's device key and its local approver) plus one session
// entry per direct pairing, signed by the same primary device key at the published keyring's
// revisions (keyring-origin.ts). So the host keeps it over the loopback keyring, and the machine's
// own loopback session still works, since both of its keys are listed.
//
// The highest revision signed is kept in a second file and a last good copy in a third, so a damaged,
// deleted or rolled-back keyring file is read from the copy when that is the newest revision, and is
// otherwise refused rather than re-signed from the start; and the listener forwards nothing while the
// host holds a newer revision than the file (direct-listener.ts).
//
// Nothing here talks to Adea: the device-local pairing has no cloud keyring to publish to. Each
// revision is kept on disk before it is handed to the host, so an approval or a revocation is never
// lost or signed twice at one revision. A revoked entry stays listed as revoked and never comes
// back.
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import {
  relayEncryptionKeyId,
  relaySigningKeyId,
  signAuthorizedSenderKeyring,
  verifyAuthorizedSenderKeyring,
  type AuthorizedSenderKeyring,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import { piRelayKeyFingerprint } from '../../../../../packages/types/src/pi-device-relay'

import { writeFileDurably } from '../durable-file'
import { signLocalKeyring } from '../local-agent/host-session'
import type { PiDeviceIdentity } from './identity'
import { assertCloudKeyringBody, CLOUD_KEYRING_FIRST_REVISION } from './keyring-origin'
import type { PiDevicePairing } from './pairing'

export type DirectKeyringInput = Readonly<{
  pairing: PiDevicePairing
  identity: PiDeviceIdentity
  statePath: string
  now?: () => Date
}>

/** Where a device-local workspace keeps its direct keyring. */
export function directKeyringPath(dataDir: string, workspaceId: string): string {
  return join(dataDir, 'components', 'pi-relay', `${workspaceId}.direct-keyring.json`)
}

/** One session a direct pairing listed, as `adea sessions` shows it. */
export type DirectKeyringSession = Readonly<{
  senderKeyId: string
  fingerprint: string
  approvedAt: string
  /** `full` runs work; `view` only reads history (the entry's content scope). */
  access: 'full' | 'view'
  revokedAt?: string
}>

class DirectKeyringError extends Error {
  constructor(readonly code: 'DIRECT_KEYRING_INVALID' | 'DIRECT_KEY_REVOKED') {
    super(code)
    this.name = 'DirectKeyringError'
  }
}

async function signed(input: DirectKeyringInput): Promise<
  Readonly<{
    primary: Awaited<ReturnType<typeof signLocalKeyring>>['primary']
    base: AuthorizedSenderKeyring
  }>
> {
  const { keyring, primary } = await signLocalKeyring(input)
  return { primary, base: keyring }
}

function pinnedFor(input: DirectKeyringInput, primary: { keyId: string; publicKey: string }) {
  return {
    primaryDeviceId: input.pairing.relay.primaryDeviceId,
    keyId: primary.keyId,
    publicKey: primary.publicKey,
  }
}

/**
 * The stored direct keyring when it verifies against this machine's primary key, or the first
 * revision (the loopback keyring's entries) when none is stored. A stored file that is damaged,
 * gone or older than the floor is restored from the last good copy beside it, but only while that
 * copy verifies and the floor proves it is the newest revision; otherwise the keyring is refused,
 * never replaced: replacing it would drop every revocation it recorded.
 */
export async function readDirectKeyring(
  input: DirectKeyringInput
): Promise<AuthorizedSenderKeyring> {
  const { primary, base } = await signed(input)
  const pinned = pinnedFor(input, primary)
  const path = input.statePath
  const stored = await readSigned(input, path, pinned)
  const floor = revisionFloor(path)
  // An older copy restored over the file would bring back keys a later revision revoked.
  if (typeof stored === 'object' && (floor === 'unreadable' || stored.revision >= floor)) {
    // A machine that paired before copies were kept gets its copy here.
    if (typeof floor === 'number' && floor > 0 && !existsSync(backupPath(path)))
      writeFileDurably(backupPath(path), `${JSON.stringify(stored)}\n`)
    return stored
  }
  if (typeof floor === 'number' && floor > 0) {
    const backup = await readSigned(input, backupPath(path), pinned)
    if (typeof backup === 'object' && backup.revision >= floor) {
      console.warn('[pi-device] direct keyring damaged or gone; restored the last good copy')
      writeFileDurably(path, `${JSON.stringify(backup)}\n`)
      return backup
    }
  }
  if (stored !== undefined) throw new DirectKeyringError('DIRECT_KEYRING_INVALID')
  // The file is gone but revisions were signed: starting over would forget their revocations.
  // A floor that cannot be read says revisions were signed, too.
  if (floor !== 0) throw new DirectKeyringError('DIRECT_KEYRING_INVALID')
  const issuedAt = (input.now?.() ?? new Date()).toISOString()
  const { signature: _signature, ...body } = base
  return sign(
    input,
    {
      ...body,
      revision: CLOUD_KEYRING_FIRST_REVISION,
      issuedAt,
      entries: body.entries.map((entry) => ({ ...entry, approvedAt: issuedAt })),
    },
    primary
  )
}

/** One keyring file: undefined when there is none, `invalid` when it does not verify. */
async function readSigned(
  input: DirectKeyringInput,
  path: string,
  pinned: ReturnType<typeof pinnedFor>
): Promise<AuthorizedSenderKeyring | 'invalid' | undefined> {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? undefined : 'invalid'
  }
  try {
    return await verifyAuthorizedSenderKeyring({
      keyring: JSON.parse(text),
      pinned,
      workspaceId: input.pairing.controlPlaneWorkspaceId,
      minimumRevision: CLOUD_KEYRING_FIRST_REVISION,
    })
  } catch {
    return 'invalid'
  }
}

async function sign(
  input: DirectKeyringInput,
  body: Parameters<typeof signAuthorizedSenderKeyring>[0],
  primary: Awaited<ReturnType<typeof signLocalKeyring>>['primary']
): Promise<AuthorizedSenderKeyring> {
  assertCloudKeyringBody(body)
  const keyring = await signAuthorizedSenderKeyring(body, primary)
  const text = `${JSON.stringify(keyring)}\n`
  // The copy first, so it is never older than the file it stands in for.
  writeFileDurably(backupPath(input.statePath), text)
  writeFileDurably(input.statePath, text)
  writeFileDurably(floorPath(input.statePath), `${keyring.revision}\n`)
  return keyring
}

/** The last good copy of the keyring file. */
function backupPath(statePath: string): string {
  return `${statePath}.bak`
}

/** The highest revision ever signed, kept beside the keyring so a rollback is caught. */
function floorPath(statePath: string): string {
  return `${statePath}.floor`
}

/** The highest revision signed; 0 only when none ever was. */
function revisionFloor(statePath: string): number | 'unreadable' {
  try {
    const value = Number(readFileSync(floorPath(statePath), 'utf8').trim())
    return Number.isInteger(value) && value > 0 ? value : 'unreadable'
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : 'unreadable'
  }
}

/**
 * Lists one paired session's keys in a new revision, as this machine's own person (the code they
 * handed out is their approval). `full` access (the default, and what every entry before access
 * existed has) runs work; `view` lists the key with the content scope, so the host refuses its
 * commands and it only reads history. A key already listed is not listed twice; a revoked key is
 * refused.
 */
export async function approveDirectSession(
  input: DirectKeyringInput,
  session: Readonly<{ signingPublicKey: string; encryptionPublicKey: string }>,
  access: 'full' | 'view' = 'full'
): Promise<AuthorizedSenderKeyring> {
  const current = await readDirectKeyring(input)
  const senderKeyId = await relaySigningKeyId('session', session.signingPublicKey)
  const existing = current.entries.find((entry) => entry.senderKeyId === senderKeyId)
  if (existing?.revokedAt !== undefined) throw new DirectKeyringError('DIRECT_KEY_REVOKED')
  if (existing) return current
  const { primary } = await signed(input)
  const issuedAt = (input.now?.() ?? new Date()).toISOString()
  const { signature: _signature, ...body } = current
  return sign(
    input,
    {
      ...body,
      revision: current.revision + 1,
      issuedAt,
      entries: [
        ...current.entries,
        {
          senderKeyId,
          kind: 'session',
          principalId: input.pairing.relay.principalId,
          signingPublicKey: session.signingPublicKey,
          encryptionKeyId: await relayEncryptionKeyId(session.encryptionPublicKey),
          encryptionPublicKey: session.encryptionPublicKey,
          approvedAt: issuedAt,
          ...(access === 'view' ? { scope: 'content' as const } : {}),
        },
      ],
    },
    primary
  )
}

/** The keys of this machine itself (its device key and local approver), never revoked here. */
export async function directOwnKeyIds(input: DirectKeyringInput): Promise<Set<string>> {
  return ownKeyIds(input)
}

async function ownKeyIds(input: DirectKeyringInput): Promise<Set<string>> {
  const { base } = await signed(input)
  return new Set(base.entries.map((entry) => entry.senderKeyId))
}

/** The paired sessions the keyring lists, without this machine's own keys. */
export async function directKeyringSessions(
  input: DirectKeyringInput,
  keyring: AuthorizedSenderKeyring
): Promise<DirectKeyringSession[]> {
  const own = await ownKeyIds(input)
  const sessions: DirectKeyringSession[] = []
  for (const entry of keyring.entries) {
    if (own.has(entry.senderKeyId)) continue
    sessions.push({
      senderKeyId: entry.senderKeyId,
      fingerprint: await piRelayKeyFingerprint(entry.signingPublicKey),
      approvedAt: entry.approvedAt,
      access: entry.scope === 'content' ? 'view' : 'full',
      ...(entry.revokedAt === undefined ? {} : { revokedAt: entry.revokedAt }),
    })
  }
  return sessions
}

/**
 * Revokes the paired sessions whose fingerprints are listed, in one new revision. This machine's
 * own keys are never revoked. Answers the keyring and the fingerprints it revoked (none: the
 * keyring as it was, with no new revision).
 */
export async function revokeDirectSessions(
  input: DirectKeyringInput,
  fingerprints: ReadonlySet<string>
): Promise<Readonly<{ keyring: AuthorizedSenderKeyring; revoked: string[] }>> {
  const current = await readDirectKeyring(input)
  const own = await ownKeyIds(input)
  const revokedAt = (input.now?.() ?? new Date()).toISOString()
  const revoked: string[] = []
  const entries = []
  for (const entry of current.entries) {
    if (own.has(entry.senderKeyId) || entry.revokedAt !== undefined) {
      entries.push(entry)
      continue
    }
    const fingerprint = await piRelayKeyFingerprint(entry.signingPublicKey)
    if (!fingerprints.has(fingerprint)) {
      entries.push(entry)
      continue
    }
    revoked.push(fingerprint)
    entries.push({ ...entry, revokedAt })
  }
  if (revoked.length === 0) return { keyring: current, revoked }
  const { primary } = await signed(input)
  const { signature: _signature, ...body } = current
  const keyring = await sign(
    input,
    { ...body, revision: current.revision + 1, issuedAt: revokedAt, entries },
    primary
  )
  return { keyring, revoked }
}
