/*
 * Guest shares of one conversation (#409): the contract the owner's window, the guest page and the
 * relay share. The owner's window seals a snapshot of the messages they chose with a fresh AES-GCM
 * key; the link carries the share id, a capability token and that key in its fragment
 * (`/guest#<share>.<token>.<key>`), so neither the key nor the token reaches a server log, a
 * Referer or browser history on the relay's side. The relay keeps the ciphertext and the token's
 * SHA-256 only. The guest's browser binds the share to itself with a secret it keeps, so a copied
 * link opens nowhere else; suggestions it leaves are sealed with the same key, for the owner alone.
 */

/** How long a share may live, as the owner picks it. */
export const GUEST_SHARE_LIFETIMES = {
  '1h': 60 * 60,
  '24h': 24 * 60 * 60,
  '7d': 7 * 24 * 60 * 60,
} as const
export type GuestShareLifetime = keyof typeof GUEST_SHARE_LIFETIMES

/** The most messages one snapshot carries, and the longest text of one. */
export const GUEST_SNAPSHOT_MAX_MESSAGES = 50
export const GUEST_SNAPSHOT_MAX_TEXT = 8000
/** The longest sealed snapshot the relay accepts (base64url characters). */
export const GUEST_SNAPSHOT_MAX_SEALED = 400_000
/** The longest suggestion a guest can leave, in characters. */
export const GUEST_FEEDBACK_MAX_TEXT = 4000
export const GUEST_FEEDBACK_MAX_SEALED = 12_000

/** One message as a guest sees it: who wrote it (a display label only), and its text. */
export type GuestSnapshotMessage = Readonly<{
  author: string
  role: 'person' | 'agent'
  text: string
  at: string
}>

/** What the owner chose to show. No ids, workspace, project, file or machine metadata. */
export type GuestSnapshot = Readonly<{
  v: 1
  title: string
  sharedBy: string
  messages: readonly GuestSnapshotMessage[]
}>

/** A share as its owner lists it. */
export type ApiGuestShare = Readonly<{
  id: string
  allowFeedback: boolean
  expiresAt: string
  revokedAt: string | null
  firstOpenedAt: string | null
  lastOpenedAt: string | null
  openCount: number
  bound: boolean
  createdAt: string
}>

export type ApiGuestFeedback = Readonly<{ id: string; sealed: string; createdAt: string }>

/** One entry of a workspace's guest link audit trail (#409 F5): ids, names and a time only. */
export type ApiGuestShareEvent = Readonly<{
  id: string
  kind: 'created' | 'opened' | 'revoked' | 'closed' | 'disabled' | 'enabled'
  /** The link it is about; null for the workspace switch. */
  shareId: string | null
  /** Who made the link, while that account exists. */
  ownerName: string | null
  /** Who did it; null for a guest or the relay itself. */
  actorName: string | null
  at: string
}>

/** A workspace's guest link switch and its recent audit trail, newest first. Admins only. */
export type ApiGuestSharePolicy = Readonly<{
  enabled: boolean
  events: readonly ApiGuestShareEvent[]
}>

/**
 * The origin a create answer names for the link (#409 F4), accepted only when it is a bare `https`
 * origin under the app's own domain: the app's host, a host below it, or a sibling under the same
 * parent (`guest.example.com` beside `app.example.com`). Anything else is undefined, so a relay
 * answer can never send a link, and the key in its fragment, to a page on someone else's domain.
 */
export function guestLinkOriginFrom(value: unknown, appOrigin: string): string | undefined {
  if (typeof value !== 'string') return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.origin !== value) return undefined
    const app = new URL(appOrigin).hostname
    const labels = app.split('.')
    const parent = labels.length > 2 ? labels.slice(1).join('.') : app
    const host = url.hostname
    return host === app || host.endsWith(`.${app}`) || host.endsWith(`.${parent}`)
      ? url.origin
      : undefined
  } catch {
    return undefined
  }
}

const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SECRET = /^[A-Za-z0-9_-]{43}$/
const SEALED = /^[A-Za-z0-9_-]+$/

export function isGuestShareSecret(value: unknown): value is string {
  return typeof value === 'string' && SECRET.test(value)
}

export function isSealedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && SEALED.test(value)
}

function base64url(bytes: Uint8Array): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function fromBase64url(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replaceAll('-', '+').replaceAll('_', '/'))
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return bytes
}

/** 32 random bytes, base64url: a capability token, a sealing key or a browser binding secret. */
export function newGuestShareSecret(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(32)))
}

export async function guestSha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  )
  return [...digest].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

async function aesKey(key: string, usage: 'encrypt' | 'decrypt'): Promise<CryptoKey> {
  if (!isGuestShareSecret(key)) throw new Error('guest_share_key_invalid')
  return crypto.subtle.importKey('raw', fromBase64url(key), { name: 'AES-GCM' }, false, [usage])
}

/**
 * Seals text under a share's key. `purpose` is bound as associated data, so a snapshot cannot be
 * passed off as a suggestion or the other way round.
 */
export async function sealGuestText(
  key: string,
  purpose: 'snapshot' | 'feedback',
  text: string
): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12))
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(`adea-guest-${purpose}-v1`) },
      await aesKey(key, 'encrypt'),
      new TextEncoder().encode(text)
    )
  )
  const out = new Uint8Array(iv.length + sealed.length)
  out.set(iv)
  out.set(sealed, iv.length)
  return base64url(out)
}

export async function openGuestText(
  key: string,
  purpose: 'snapshot' | 'feedback',
  sealed: string
): Promise<string> {
  const bytes = fromBase64url(sealed)
  if (bytes.length < 12 + 16) throw new Error('guest_share_sealed_invalid')
  const plain = await crypto.subtle.decrypt(
    {
      name: 'AES-GCM',
      iv: bytes.slice(0, 12),
      additionalData: new TextEncoder().encode(`adea-guest-${purpose}-v1`),
    },
    await aesKey(key, 'decrypt'),
    bytes.slice(12)
  )
  return new TextDecoder('utf-8', { fatal: true }).decode(plain)
}

const boundedText = (item: unknown, max: number) => typeof item === 'string' && item.length <= max

/** A snapshot, strictly: exact keys, bounded sizes, display text only. */
export function parseGuestSnapshot(value: unknown): GuestSnapshot | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const keys = Object.keys(record).toSorted().join(',')
  if (keys !== 'messages,sharedBy,title,v' || record.v !== 1) return undefined
  if (!boundedText(record.title, 200) || !boundedText(record.sharedBy, 120)) return undefined
  if (!Array.isArray(record.messages) || record.messages.length > GUEST_SNAPSHOT_MAX_MESSAGES)
    return undefined
  for (const message of record.messages as unknown[]) {
    if (typeof message !== 'object' || message === null) return undefined
    const entry = message as Record<string, unknown>
    if (Object.keys(entry).toSorted().join(',') !== 'at,author,role,text') return undefined
    if (!boundedText(entry.author, 120) || !boundedText(entry.text, GUEST_SNAPSHOT_MAX_TEXT))
      return undefined
    if (entry.role !== 'person' && entry.role !== 'agent') return undefined
    if (!boundedText(entry.at, 40)) return undefined
  }
  return record as GuestSnapshot
}

/** The parts of a guest link's fragment. */
export type GuestLink = Readonly<{ shareId: string; token: string; key: string }>

export function guestLinkUrl(origin: string, link: GuestLink): string {
  return `${origin.replace(/\/+$/, '')}/guest#${link.shareId}.${link.token}.${link.key}`
}

/** Reads `#<share>.<token>.<key>`; undefined for anything else. */
export function parseGuestLinkHash(hash: string): GuestLink | undefined {
  const match = /^#([0-9a-f-]{36})\.([A-Za-z0-9_-]{43})\.([A-Za-z0-9_-]{43})$/.exec(hash)
  if (!match || !ID.test(match[1]!)) return undefined
  return { shareId: match[1]!, token: match[2]!, key: match[3]! }
}

export function isGuestShareId(value: unknown): value is string {
  return typeof value === 'string' && ID.test(value)
}
