// "Both ways" for a direct pairing (adea#313). After machine A pairs to machine B and its person
// chose both directions, A offers B a pairing code for A's own listener, so B can control A too. B
// never takes that on its own: its person approves the offer on B, and only then does B pair back
// with the code. A's listener then lists B's session, which is A's grant; B's approval is what
// makes B's link. Each direction is one grant, approved on the machine it controls.
//
// The offer travels over the channel the first pairing made, as one authenticated relay command
// (the protocol's HPKE seal and signature, the same envelope a Dev request uses): it is signed by
// the session key A just had listed on B, so B opens it against its own keyring (a key it revoked
// offers nothing), and the code inside is sealed to B's device encryption key from the keyring B
// signed, so nobody on the path learns the code. B remembers every offer it opened, so a copied
// one is never asked about twice. No crypto of its own lives here.
import {
  AuthenticatedRelayError,
  generateRelayEncryptionKeyPair,
  openAuthenticatedRelayCommand,
  relaySigningKeyPairFromSeed,
  sealAuthenticatedRelayCommand,
  type AuthorizedSenderKeyring,
  type RelayEncryptionKeyPair,
  type RelayReplayStore,
} from '@adea-ai/runtime-gateway-protocol/device-relay'

import {
  canonicalDirectPairCode,
  DIRECT_PAIR_CODE_TTL_MS,
  isDirectPairAddress,
  type DirectPairInvite,
} from '../../../../../packages/types/src/direct-pair'

import { directUrl, type DirectMachineRecord } from './direct-client'

/** The listener route that takes an offer. */
export const DIRECT_REVERSE_OFFER_PATH = '/v1/pair/reverse-offer'
/** Names what the sealed plaintext is, so no other command's plaintext reads as an offer. */
const PURPOSE = 'adea-direct-reverse-offer/2'
/** How long an offer may wait on the wire; the envelope expires then. */
const OFFER_FRESH_MS = 5 * 60_000
const LABEL = /^[\p{L}\p{N} ._'()-]{1,64}$/u

export type DirectReverseOfferBody = Readonly<{
  v: 2
  /** One authenticated relay command (`metadata_command`) from A's session to B's device key. */
  envelope: unknown
}>

/** What B learns from an offer it opened. */
export type DirectReverseOffer = Readonly<{
  senderKeyId: string
  signingPublicKey: string
  label: string
  reverseOnly: boolean
  invite: DirectPairInvite & Readonly<{ expiresAt: string }>
}>

export class DirectReverseOfferError extends Error {
  constructor(
    readonly code:
      | 'DIRECT_REVERSE_OFFER_INVALID'
      | 'DIRECT_REVERSE_OFFER_STALE'
      | 'DIRECT_REVERSE_OFFER_SENDER_UNKNOWN'
  ) {
    super(code)
    this.name = 'DirectReverseOfferError'
  }
}

/** The machine's own device entry in a keyring (its device id is pinned in the pairing record). */
function deviceEntry(keyring: AuthorizedSenderKeyring, deviceId: string) {
  const entry = keyring.entries.find(
    (candidate) =>
      candidate.kind === 'device' &&
      candidate.deviceId === deviceId &&
      candidate.encryptionPublicKey !== undefined &&
      candidate.revokedAt === undefined
  )
  if (!entry?.encryptionPublicKey || !entry.encryptionKeyId)
    throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_INVALID')
  return { keyId: entry.encryptionKeyId, publicKey: entry.encryptionPublicKey }
}

/**
 * A's side: the offer for B, signed by A's session on B (`record`) and sealed to B's device key
 * from B's verified keyring.
 */
export async function sealDirectReverseOffer(
  input: Readonly<{
    record: DirectMachineRecord
    keyring: AuthorizedSenderKeyring
    invite: DirectPairInvite & Readonly<{ expiresAt: string }>
    label: string
    reverseOnly?: boolean
    now?: () => Date
  }>
): Promise<DirectReverseOfferBody> {
  if (!LABEL.test(input.label)) throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_INVALID')
  const session = await relaySigningKeyPairFromSeed('session', input.record.signingSeed)
  const own = input.keyring.entries.find((entry) => entry.senderKeyId === session.keyId)
  if (!own) throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_INVALID')
  const at = input.now?.() ?? new Date()
  const plaintext = new TextEncoder().encode(
    JSON.stringify({
      purpose: PURPOSE,
      label: input.label,
      reverseOnly: input.reverseOnly === true,
      code: input.invite.code,
      addresses: input.invite.addresses,
      expiresAt: input.invite.expiresAt,
    })
  )
  const envelope = await sealAuthenticatedRelayCommand({
    recipient: deviceEntry(input.keyring, input.record.primaryDeviceId),
    targetDeviceId: input.record.primaryDeviceId,
    workspaceId: input.record.workspaceId,
    commandId: `cmd_${crypto.randomUUID().replaceAll('-', '')}`,
    payloadType: 'metadata_command',
    payloadSchemaVersion: 1,
    issuedAt: at.toISOString(),
    expiresAt: new Date(at.getTime() + OFFER_FRESH_MS).toISOString(),
    plaintext,
    // An offer has no answer to seal; the return key is thrown away.
    returnKey: await generateRelayEncryptionKeyPair(),
    sender: { keyId: session.keyId, principalId: own.principalId, privateKey: session.privateKey },
  })
  return { v: 2, envelope }
}

const STALE = new Set(['RELAY_ENVELOPE_EXPIRED', 'RELAY_ENVELOPE_LIFETIME_INVALID'])
const UNKNOWN = new Set([
  'RELAY_SENDER_UNAUTHENTICATED',
  'RELAY_SENDER_REVOKED',
  'RELAY_SENDER_OTHER_MACHINE',
])

/**
 * B's side: opens an offer against B's own signed keyring. The sender must be a live paired
 * session there, the envelope its own, first seen and fresh, and the code and addresses well
 * formed. Whether B's person accepts it is the caller's question.
 */
export async function openDirectReverseOffer(
  input: Readonly<{
    body: unknown
    keyring: AuthorizedSenderKeyring
    workspaceId: string
    /** B's own relay device id, which the envelope must name. */
    deviceId: string
    /** B's own signing key id, whose keyring entry says who may command it. */
    deviceSigningKeyId: string
    /** B's device encryption key pair, as identity.ts derives it. */
    encryption: RelayEncryptionKeyPair
    /** Offers already opened; serve keeps it on disk. */
    replay: RelayReplayStore
    now?: () => Date
  }>
): Promise<DirectReverseOffer> {
  const body = input.body as { v?: unknown; envelope?: unknown } | null
  if (
    typeof body !== 'object' ||
    body === null ||
    Array.isArray(body) ||
    Object.keys(body).length !== 2 ||
    body.v !== 2 ||
    typeof body.envelope !== 'object'
  )
    throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_INVALID')
  const at = input.now?.() ?? new Date()
  const now = at.getTime()
  // A session key that pairing listed for content only may still offer: the offer reads nothing.
  const keyring = {
    ...input.keyring,
    entries: input.keyring.entries.map((entry) => {
      if (entry.kind !== 'session' || entry.scope !== 'content') return entry
      const { scope: _scope, ...rest } = entry
      return rest
    }),
  } as AuthorizedSenderKeyring
  let opened: Awaited<ReturnType<typeof openAuthenticatedRelayCommand>>
  try {
    opened = await openAuthenticatedRelayCommand({
      envelope: body.envelope,
      recipient: input.encryption,
      deviceId: input.deviceId,
      deviceSigningKeyId: input.deviceSigningKeyId,
      workspaceId: input.workspaceId,
      keyring,
      replay: input.replay,
      now: at,
    })
  } catch (error) {
    const code = error instanceof AuthenticatedRelayError ? error.code : ''
    if (STALE.has(code)) throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_STALE')
    if (UNKNOWN.has(code)) throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_SENDER_UNKNOWN')
    throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_INVALID')
  }
  const { sender, header } = opened
  if (sender.kind !== 'session' || sender.revokedAt !== undefined)
    throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_SENDER_UNKNOWN')
  // A copy of an offer already opened is never asked about again.
  if (opened.delivery !== 'first') throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_STALE')
  if (
    header.payloadType !== 'metadata_command' ||
    Date.parse(header.expiresAt) - Date.parse(header.issuedAt) > OFFER_FRESH_MS
  )
    throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_INVALID')
  let offer: {
    purpose?: unknown
    label?: unknown
    reverseOnly?: unknown
    code?: unknown
    addresses?: unknown
    expiresAt?: unknown
  }
  try {
    offer = JSON.parse(new TextDecoder().decode(opened.plaintext))
  } catch {
    throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_INVALID')
  }
  const expiresAt = typeof offer?.expiresAt === 'string' ? Date.parse(offer.expiresAt) : NaN
  if (
    typeof offer !== 'object' ||
    offer === null ||
    offer.purpose !== PURPOSE ||
    typeof offer.label !== 'string' ||
    !LABEL.test(offer.label) ||
    typeof offer.reverseOnly !== 'boolean' ||
    typeof offer.code !== 'string' ||
    canonicalDirectPairCode(offer.code) === null ||
    !Array.isArray(offer.addresses) ||
    offer.addresses.length < 1 ||
    offer.addresses.length > 8 ||
    !offer.addresses.every((address) => typeof address === 'string' && address.length <= 64) ||
    Number.isNaN(expiresAt) ||
    expiresAt > now + DIRECT_PAIR_CODE_TTL_MS + OFFER_FRESH_MS
  )
    throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_INVALID')
  if (expiresAt <= now) throw new DirectReverseOfferError('DIRECT_REVERSE_OFFER_STALE')
  return {
    senderKeyId: sender.senderKeyId,
    signingPublicKey: sender.signingPublicKey,
    label: offer.label,
    reverseOnly: offer.reverseOnly,
    invite: {
      code: offer.code,
      addresses: offer.addresses as string[],
      expiresAt: offer.expiresAt as string,
    },
  }
}

/** Whether every address in an offer is one a pairing may dial (a LAN or Tailscale route). */
export function directReverseOfferDialable(
  offer: DirectReverseOffer,
  dialable: (address: string) => boolean = isDirectPairAddress
): boolean {
  return offer.invite.addresses.every((address) => dialable(address))
}

/**
 * A's side: posts the offer to B's listener, trying B's routes in order. Answers B's status
 * (202 when B queued it for its person), or 0 when no route answered.
 */
export async function sendDirectReverseOffer(
  input: Readonly<{
    addresses: readonly string[]
    body: DirectReverseOfferBody
    fetchImpl?: typeof fetch
  }>
): Promise<number> {
  const fetchImpl = input.fetchImpl ?? fetch
  for (const address of input.addresses) {
    try {
      // Plain HTTP like every direct route (direct-client.ts): the body is signed and the code in
      // it sealed.
      const response = await fetchImpl(directUrl(address, DIRECT_REVERSE_OFFER_PATH), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input.body),
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      })
      await response.body?.cancel().catch(() => undefined)
      return response.status
    } catch {
      // The next route.
    }
  }
  return 0
}
