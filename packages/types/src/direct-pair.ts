// Direct pairing: how Adea pairs with a machine running `adea serve --listen`, with no account.
//
// Adea's relay keeps the transport untrusted: every command is sealed to the machine's key and
// signed by a session key the machine's own keyring lists. A direct listener carries the same
// sealed envelopes in the relay's place. What it adds is the step that puts a session key on the
// keyring: a one-time code the machine prints, run through CPace (./cpace), stands in for the two
// fingerprints a person compares when approving through the relay.
//
// One pairing is three requests over the listener:
//
// 1. hello: Adea sends a fresh nonce and the session keys it wants listed. The machine answers
//    with its own nonce and its primary device key, workspace and device id.
// 2. share: Adea (CPace initiator) sends Ya. The machine (responder) answers Yb and its tag Tb.
// 3. confirm: Adea checks Tb, then sends Ta. The machine checks Ta and only then signs a keyring
//    revision that lists the session keys, and answers it.
//
// The sid is hashed from both nonces, and CI lists the protocol version, both roles and every key
// either side relies on, so a party that does not hold the code cannot swap any of them: a
// different CI gives a different generator and the tags fail. The ISK itself is not used for
// anything beyond the tags, so nothing is derived from it.
import { sha512 } from '@noble/hashes/sha2.js'

import { lvCat } from './cpace-core'

/** The protocol version, the first field of CI. */
const DIRECT_PAIR_VERSION = 'adea-direct-pair/1'

export const DIRECT_PAIR_HELLO_PATH = '/v1/pair/hello'
export const DIRECT_PAIR_SHARE_PATH = '/v1/pair/share'
export const DIRECT_PAIR_CONFIRM_PATH = '/v1/pair/confirm'
/** The listener's read of the newest signed keyring. It is public: the primary key signs it. */
export const DIRECT_KEYRING_PATH = '/v1/relay/keyring'
/**
 * The listener's read of one paired session's content key wraps, by its sender key id after the
 * prefix. Public like the keyring: each wrap is sealed to that session and signed by the primary.
 */
export const DIRECT_CONTENT_KEYS_PATH = '/v1/relay/content-keys/'
/** A session sender key id as the relay protocol makes them (`spk_` and 32 hex digits). */
export const DIRECT_SESSION_KEY_ID = /^spk_[0-9a-f]{32}$/

/** How long a pairing code stays valid. */
export const DIRECT_PAIR_CODE_TTL_MS = 10 * 60_000
/** Runs (shares) a code allows before it is burned; each failed run is one online guess. */
export const DIRECT_PAIR_CODE_ATTEMPTS = 5
/** How long one run may sit between hello and confirm. */
export const DIRECT_PAIR_RUN_TTL_MS = 60_000
/** Runs held at once; more are refused until one finishes or expires. */
export const DIRECT_PAIR_MAX_RUNS = 4
/** Largest pairing request body the listener reads. */
export const DIRECT_PAIR_MAX_BODY = 4_096

/** Crockford base32, without I, L, O and U. */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
/** 10 symbols of 5 bits: 50 bits of entropy, shown as two groups of five. */
const DIRECT_PAIR_CODE_SYMBOLS = 10

/**
 * A new one-time code, `XXXXX-XXXXX`. Each symbol is one random byte's low five bits, so every
 * symbol is uniform (32 divides 256).
 */
export function generateDirectPairCode(random: (length: number) => Uint8Array): string {
  const bytes = random(DIRECT_PAIR_CODE_SYMBOLS)
  if (bytes.length !== DIRECT_PAIR_CODE_SYMBOLS) throw new Error('random source returned short')
  let code = ''
  for (const byte of bytes) code += CROCKFORD[byte & 31]
  return `${code.slice(0, 5)}-${code.slice(5)}`
}

/**
 * The canonical bytes both sides hash for a typed code: upper case, dashes and spaces dropped,
 * and the letters Crockford reads as digits (I and L as 1, O as 0) mapped. Null for anything that
 * is not exactly ten symbols, so a mistyped code fails here rather than as a spent attempt.
 */
export function canonicalDirectPairCode(typed: string): Uint8Array | null {
  const cleaned = typed.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0')
  if (cleaned.length !== DIRECT_PAIR_CODE_SYMBOLS) return null
  for (const symbol of cleaned) if (!CROCKFORD.includes(symbol)) return null
  return new TextEncoder().encode(cleaned)
}

/** The addresses and code a QR (or a pasted link) carries: `adea-pair:<code>@<host:port>,...`. */
export type DirectPairInvite = Readonly<{ code: string; addresses: readonly string[] }>

/** An IP literal and a port. A listener advertises only addresses, so an invite never needs a name. */
const ADDRESS = /^(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]{2,39}\]):\d{1,5}$/

/**
 * Addresses an invite may never name, in the canonical spelling the URL parser writes: this
 * machine itself (127/8, ::1), unspecified (0/8, ::), link-local (169.254/16, fe80::/10), and
 * IPv6 forms that carry an IPv4 address (::ffff:0:0/96 and the deprecated ::/96).
 */
const LOCAL_HOST =
  /^(?:127\.\d+\.\d+\.\d+|0\.\d+\.\d+\.\d+|169\.254\.\d+\.\d+|\[(?:::|::1|::ffff:[0-9a-f.:]*|::[0-9a-f]{1,4}:[0-9a-f]{1,4}|fe[89ab][0-9a-f]:[0-9a-f:]*)\])$/

/**
 * Whether a `host:port` is one a direct pairing may dial: an IP literal in its one canonical
 * spelling, not this machine, unspecified or link-local, and a port. The spelling is compared
 * with what the URL parser makes of it, so `127.1`, `0x7f000001`, `2130706433` or `[::0:1]`,
 * which all dial this machine, are refused rather than matched by pattern.
 */
export function isDirectPairAddress(value: string): boolean {
  if (!ADDRESS.test(value)) return false
  const colon = value.lastIndexOf(':')
  const host = value.slice(0, colon)
  const port = Number(value.slice(colon + 1))
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return false
  let parsed: string
  try {
    parsed = new URL(`http://${host}/`).hostname
  } catch {
    return false
  }
  return parsed === host && !LOCAL_HOST.test(host)
}

export function formatDirectPairInvite(invite: DirectPairInvite): string {
  return `adea-pair:${invite.code}@${invite.addresses.join(',')}`
}

/** Parses an invite; null unless the code is canonical and every address is well formed. */
export function parseDirectPairInvite(text: string): DirectPairInvite | null {
  const match = /^adea-pair:([^@\s]+)@(\S+)$/.exec(text.trim())
  if (!match) return null
  const code = match[1]!
  if (!canonicalDirectPairCode(code)) return null
  const addresses = match[2]!.split(',')
  if (addresses.length === 0 || addresses.length > 8 || !addresses.every(isDirectPairAddress))
    return null
  return { code, addresses }
}

const BASE64URL = /^[A-Za-z0-9_-]*$/

function decode(value: unknown, bytes: number): Uint8Array | null {
  if (typeof value !== 'string' || !BASE64URL.test(value)) return null
  if (value.length !== Math.ceil((bytes * 4) / 3)) return null
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'))
  if (binary.length !== bytes) return null
  const decoded = Uint8Array.from(binary, (char) => char.charCodeAt(0))
  // Only the one canonical spelling: trailing bits set would give two strings for one key.
  return encodeDirectPairBytes(decoded) === value ? decoded : null
}

export function encodeDirectPairBytes(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const present = Object.keys(value)
  return present.length === keys.length && present.every((key) => keys.includes(key))
}

/** A base64url public key as the relay protocol writes them (Ed25519 and X25519: 32 bytes). */
function isPublicKey(value: unknown): value is string {
  return decode(value, 32) !== null
}

const LABEL = /^[\p{L}\p{N} ._'()-]{1,64}$/u
const ID = /^[A-Za-z0-9_-]{8,80}$/
const NONCE_BYTES = 32
const SHARE_BYTES = 32
const TAG_BYTES = 64

export type DirectPairHello = Readonly<{
  nonce: Uint8Array
  /** What the machine lists the session as, and shows in `adea sessions`. */
  label: string
  signingPublicKey: string
  encryptionPublicKey: string
}>

export function parseDirectPairHello(value: unknown): DirectPairHello | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, ['nonce', 'label', 'signingPublicKey', 'encryptionPublicKey'])
  )
    return null
  const nonce = decode(value.nonce, NONCE_BYTES)
  if (
    !nonce ||
    typeof value.label !== 'string' ||
    !LABEL.test(value.label) ||
    !isPublicKey(value.signingPublicKey) ||
    !isPublicKey(value.encryptionPublicKey) ||
    value.signingPublicKey === value.encryptionPublicKey
  )
    return null
  return {
    nonce,
    label: value.label,
    signingPublicKey: value.signingPublicKey,
    encryptionPublicKey: value.encryptionPublicKey,
  }
}

export type DirectPairWelcome = Readonly<{
  runId: string
  nonce: Uint8Array
  workspaceId: string
  primaryDeviceId: string
  primarySigningPublicKey: string
}>

export function parseDirectPairWelcome(value: unknown): DirectPairWelcome | null {
  if (
    !isRecord(value) ||
    !exactKeys(value, [
      'runId',
      'nonce',
      'workspaceId',
      'primaryDeviceId',
      'primarySigningPublicKey',
    ])
  )
    return null
  const nonce = decode(value.nonce, NONCE_BYTES)
  if (
    !nonce ||
    typeof value.runId !== 'string' ||
    !ID.test(value.runId) ||
    typeof value.workspaceId !== 'string' ||
    !ID.test(value.workspaceId) ||
    typeof value.primaryDeviceId !== 'string' ||
    !ID.test(value.primaryDeviceId) ||
    !isPublicKey(value.primarySigningPublicKey)
  )
    return null
  return {
    runId: value.runId,
    nonce,
    workspaceId: value.workspaceId,
    primaryDeviceId: value.primaryDeviceId,
    primarySigningPublicKey: value.primarySigningPublicKey,
  }
}

export type DirectPairShare = Readonly<{ runId: string; share: Uint8Array }>

export function parseDirectPairShare(value: unknown): DirectPairShare | null {
  if (!isRecord(value) || !exactKeys(value, ['runId', 'share'])) return null
  const share = decode(value.share, SHARE_BYTES)
  if (!share || typeof value.runId !== 'string' || !ID.test(value.runId)) return null
  return { runId: value.runId, share }
}

export type DirectPairShareReply = Readonly<{ share: Uint8Array; confirmation: Uint8Array }>

export function parseDirectPairShareReply(value: unknown): DirectPairShareReply | null {
  if (!isRecord(value) || !exactKeys(value, ['share', 'confirmation'])) return null
  const share = decode(value.share, SHARE_BYTES)
  const confirmation = decode(value.confirmation, TAG_BYTES)
  return share && confirmation ? { share, confirmation } : null
}

export type DirectPairConfirm = Readonly<{ runId: string; confirmation: Uint8Array }>

export function parseDirectPairConfirm(value: unknown): DirectPairConfirm | null {
  if (!isRecord(value) || !exactKeys(value, ['runId', 'confirmation'])) return null
  const confirmation = decode(value.confirmation, TAG_BYTES)
  if (!confirmation || typeof value.runId !== 'string' || !ID.test(value.runId)) return null
  return { runId: value.runId, confirmation }
}

const encoder = new TextEncoder()

/** sid: SHA-512 over both nonces, initiator first, cut to 32 bytes. */
export function directPairSid(initiatorNonce: Uint8Array, responderNonce: Uint8Array): Uint8Array {
  return sha512(
    lvCat(encoder.encode(`${DIRECT_PAIR_VERSION} sid`), initiatorNonce, responderNonce)
  ).slice(0, 32)
}

/**
 * CI: the version, then the initiator (the session keys and label it asked to list), then the
 * responder (the workspace, device and primary key whose keyring will list them).
 */
export function directPairCi(
  hello: Pick<DirectPairHello, 'label' | 'signingPublicKey' | 'encryptionPublicKey'>,
  welcome: Pick<DirectPairWelcome, 'workspaceId' | 'primaryDeviceId' | 'primarySigningPublicKey'>
): Uint8Array {
  return lvCat(
    encoder.encode(DIRECT_PAIR_VERSION),
    encoder.encode('initiator'),
    encoder.encode(hello.signingPublicKey),
    encoder.encode(hello.encryptionPublicKey),
    encoder.encode(hello.label),
    encoder.encode('responder'),
    encoder.encode(welcome.workspaceId),
    encoder.encode(welcome.primaryDeviceId),
    encoder.encode(welcome.primarySigningPublicKey)
  )
}
