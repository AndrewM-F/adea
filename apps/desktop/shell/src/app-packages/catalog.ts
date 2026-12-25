// The app catalog (`adea.app-catalog/v1`). Every source (Adea's own, a registry anyone adds)
// publishes one; it is the only thing that says which archive is which app. Each entry
// pins the archive's URL, size and SHA-256 and the SHA-256 of the `adea-app.json` inside it, so the
// archive itself never has to be believed. A digest file published next to an archive is not used:
// whoever can upload the archive can rewrite that file too.
//
// Signing: Ed25519 over the ASCII string `adea.app-catalog/v1:<hex sha256 of the canonical body>`.
// The canonical body is JSON with object keys sorted at every level and no whitespace, so the
// signer (scripts/apps/sign-app-catalog.ts) and this check agree byte for byte.
//
// Signing is optional. A source with keys must send a catalog signed by one of them (a bad or missing
// signature is refused, never read as unsigned) and its apps are verified. A source without keys
// sends the bare body or `{ catalog }`: it is still schema-checked and size-capped, and per-file
// hashes still hold at install, but its apps are unverified.
//
// The signature and the digest cover the whole document as it was sent. An entry this ADEA can't read
// (a permission or field added later) is then left out by itself: it is never offered, and the other
// entries, the revocations and the sequence count as before. A revocation it can't read fails the
// document, since ignoring one would keep a withdrawn app running.
//
// Freshness: a catalog carries a `sequence` that never goes down for a source (an old, validly
// signed catalog cannot be replayed to bring back a revoked version once a newer one was seen).
// `expiresAt` is optional: a source that sets it stops working after that date; the community
// catalog sets none, so it never needs re-signing just to stay valid.
import { createHash, createPublicKey, verify } from 'node:crypto'

import {
  type AppKind,
  type AppPermissionGrant,
  compareSemver,
  isAppId,
  isPermissionGrant,
  isSemver,
} from './manifest'
import { isRecord } from '../is-record'

const APP_CATALOG_SCHEMA = 'adea.app-catalog/v1'
const SIGNING_PREFIX = `${APP_CATALOG_SCHEMA}:`
/** Clock skew tolerated on `issuedAt`. */
const ISSUED_SKEW_MS = 10 * 60 * 1000
export const MAX_CATALOG_BYTES = 1024 * 1024
/** Per-archive ceilings; a source can set lower ones per entry. */
const MAX_ARCHIVE_BYTES = 512 * 1024 * 1024
const MAX_UNPACKED_BYTES = 2 * 1024 * 1024 * 1024

/** A key a source signs with: an id and the raw 32-byte Ed25519 public key, base64. */
export type CatalogKey = Readonly<{ keyId: string; publicKey: string }>

export type CatalogEntry = Readonly<{
  id: string
  version: string
  name: string
  publisher: string
  description: string
  kind: AppKind
  permissions: readonly AppPermissionGrant[]
  minAdea: string
  /** Absolute https URL, or a path relative to the catalog's own URL. */
  url: string
  sha256: string
  bytes: number
  unpackedBytes: number
  /** SHA-256 of the `adea-app.json` inside the archive. */
  manifestSha256: string
  /** Installed with Adea on first start (an Adea-source app the user has not removed). */
  defaultInstall?: boolean
  /**
   * The app's icon published next to its archive (a PNG or SVG path relative to the catalog, or an
   * https URL), pinned by `iconSha256`, so the App Library can show it before an install. An SVG
   * is a one-colour glyph the App Library draws in the theme's text colour (like Adea's own
   * icons); a coloured logo is a PNG.
   */
  icon?: string
  iconSha256?: string
}>

export type CatalogRevocation = Readonly<{ id: string; version?: string; reason: string }>

export type CatalogBody = Readonly<{
  schema: typeof APP_CATALOG_SCHEMA
  source: string
  sequence: number
  issuedAt: string
  /** Optional: when set, the catalog is refused after this time. */
  expiresAt?: string
  apps: readonly CatalogEntry[]
  revoked: readonly CatalogRevocation[]
}>

type SignedCatalog = Readonly<{
  /** The entries this ADEA can read; everything else is as it was sent. */
  catalog: CatalogBody
  /** The body as it was sent, which is what was signed. */
  sent: CatalogBody
  skipped: readonly SkippedEntry[]
  keyId?: string
  signature?: string
}>

/** An entry this ADEA can't read, with what it calls itself. */
type SkippedEntry = Readonly<{ index: number; id?: string; version?: string }>

type CatalogRefusal =
  | 'catalog_invalid'
  | 'untrusted_key'
  | 'signature_invalid'
  | 'wrong_source'
  | 'not_yet_valid'
  | 'expired'
  | 'rolled_back'

/** JSON with keys sorted at every level and no whitespace. Only plain JSON values are accepted. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>
    const keys = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .toSorted()
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`
  }
  throw new TypeError(`canonicalJson: unsupported ${typeof value}`)
}

function catalogDigest(body: CatalogBody): string {
  return createHash('sha256').update(canonicalJson(body)).digest('hex')
}

/** The exact bytes a source signs. */
export function catalogSigningPayload(body: CatalogBody): Buffer {
  return Buffer.from(`${SIGNING_PREFIX}${catalogDigest(body)}`, 'ascii')
}

const HEX64 = /^[a-f0-9]{64}$/
const KEY_ID = /^[a-z0-9][a-z0-9.-]{1,63}$/
const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/

function isUrlOrPath(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return false
  if (value.trim() !== value || value.includes('\\') || value.includes('#')) return false
  if (value.startsWith('https://')) {
    try {
      downloadableUrl(new URL(value))
      return true
    } catch {
      return false
    }
  }
  // Resolve relative paths only below the catalog directory, including URL-escaped segments.
  if (/^[a-z][a-z0-9+.-]*:/i.test(value)) return false
  try {
    const base = new URL('http://127.0.0.1/apps/catalog.json')
    const resolved = new URL(value, base)
    const path = decodeURIComponent(value.split('?')[0] ?? '')
    return (
      resolved.origin === base.origin &&
      resolved.pathname.startsWith('/apps/') &&
      path !== '' &&
      !path.startsWith('/') &&
      !path.includes('\\') &&
      !path.split('/').some((part) => part === '..' || part === '.')
    )
  } catch {
    return false
  }
}

function isTimestamp(value: unknown): value is string {
  return typeof value === 'string' && !Number.isNaN(Date.parse(value)) && value.endsWith('Z')
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max
}

function size(value: unknown, max: number): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= max
}

function parseEntry(raw: unknown): CatalogEntry | null {
  if (!isRecord(raw)) return null
  const allowed = [
    'id',
    'version',
    'name',
    'publisher',
    'description',
    'kind',
    'permissions',
    'minAdea',
    'url',
    'sha256',
    'bytes',
    'unpackedBytes',
    'manifestSha256',
    'defaultInstall',
    'icon',
    'iconSha256',
  ]
  if (!Object.keys(raw).every((key) => allowed.includes(key))) return null
  if (!isAppId(raw.id) || !isSemver(raw.version) || !isSemver(raw.minAdea)) return null
  if (!text(raw.name, 40) || !text(raw.publisher, 80) || !text(raw.description, 200)) return null
  if (raw.kind !== 'module' && raw.kind !== 'content') return null
  if (
    !Array.isArray(raw.permissions) ||
    raw.permissions.length > 16 ||
    !raw.permissions.every(isPermissionGrant) ||
    new Set(raw.permissions).size !== raw.permissions.length
  )
    return null
  if (!isUrlOrPath(raw.url)) return null
  if (typeof raw.sha256 !== 'string' || !HEX64.test(raw.sha256)) return null
  if (typeof raw.manifestSha256 !== 'string' || !HEX64.test(raw.manifestSha256)) return null
  if (!size(raw.bytes, MAX_ARCHIVE_BYTES) || !size(raw.unpackedBytes, MAX_UNPACKED_BYTES))
    return null
  if (raw.defaultInstall !== undefined && typeof raw.defaultInstall !== 'boolean') return null
  if ((raw.icon === undefined) !== (raw.iconSha256 === undefined)) return null
  if (
    raw.icon !== undefined &&
    (!isUrlOrPath(raw.icon) ||
      !/\.(?:png|svg)$/i.test(raw.icon) ||
      typeof raw.iconSha256 !== 'string' ||
      !HEX64.test(raw.iconSha256))
  )
    return null
  return Object.freeze({
    id: raw.id,
    version: raw.version,
    name: raw.name,
    publisher: raw.publisher,
    description: raw.description,
    kind: raw.kind,
    permissions: Object.freeze([...(raw.permissions as AppPermissionGrant[])]),
    minAdea: raw.minAdea,
    url: raw.url,
    sha256: raw.sha256,
    bytes: raw.bytes as number,
    unpackedBytes: raw.unpackedBytes as number,
    manifestSha256: raw.manifestSha256,
    ...(typeof raw.defaultInstall === 'boolean' ? { defaultInstall: raw.defaultInstall } : {}),
    ...(typeof raw.icon === 'string'
      ? { icon: raw.icon, iconSha256: raw.iconSha256 as string }
      : {}),
  })
}

function parseRevocation(raw: unknown): CatalogRevocation | null {
  if (!isRecord(raw)) return null
  if (!Object.keys(raw).every((key) => ['id', 'version', 'reason'].includes(key))) return null
  if (!isAppId(raw.id) || !text(raw.reason, 200)) return null
  if (raw.version !== undefined && !isSemver(raw.version)) return null
  return Object.freeze({
    id: raw.id,
    reason: raw.reason,
    ...(raw.version ? { version: raw.version } : {}),
  })
}

/**
 * Structure only; no signature or freshness checks. Takes `{ catalog, keyId, signature }`, an
 * unsigned `{ catalog }`, or the bare body.
 */
function parseSignedCatalog(raw: unknown): SignedCatalog | null {
  if (isRecord(raw) && raw.schema === APP_CATALOG_SCHEMA) raw = { catalog: raw }
  if (
    !isRecord(raw) ||
    !Object.keys(raw).every((key) => ['catalog', 'keyId', 'signature'].includes(key))
  )
    return null
  if ((raw.keyId === undefined) !== (raw.signature === undefined)) return null
  if (raw.keyId !== undefined && (typeof raw.keyId !== 'string' || !KEY_ID.test(raw.keyId)))
    return null
  if (
    raw.signature !== undefined &&
    (typeof raw.signature !== 'string' || raw.signature.length > 128)
  )
    return null
  const body = raw.catalog
  if (!isRecord(body)) return null
  const keys = ['schema', 'source', 'sequence', 'issuedAt', 'apps', 'revoked']
  const allowed = [...keys, 'expiresAt']
  if (!keys.every((key) => key in body) || !Object.keys(body).every((key) => allowed.includes(key)))
    return null
  if (body.schema !== APP_CATALOG_SCHEMA) return null
  if (typeof body.source !== 'string' || !SOURCE_ID.test(body.source)) return null
  if (
    typeof body.sequence !== 'number' ||
    !Number.isSafeInteger(body.sequence) ||
    body.sequence < 0
  )
    return null
  if (!isTimestamp(body.issuedAt)) return null
  if (body.expiresAt !== undefined && !isTimestamp(body.expiresAt)) return null
  if (!Array.isArray(body.apps) || body.apps.length > 2000) return null
  if (!Array.isArray(body.revoked) || body.revoked.length > 2000) return null
  const revoked = body.revoked.map(parseRevocation)
  if (revoked.some((entry) => entry === null)) return null
  const apps: CatalogEntry[] = []
  const skipped: SkippedEntry[] = []
  const seen = new Set<string>()
  for (const [index, item] of body.apps.entries()) {
    const entry = parseEntry(item)
    if (!entry) {
      skipped.push(skippedEntry(item, index))
      continue
    }
    apps.push(entry)
    const key = `${entry.id}@${entry.version}`
    if (seen.has(key)) return null
    seen.add(key)
  }
  return Object.freeze({
    ...(typeof raw.keyId === 'string' ? { keyId: raw.keyId } : {}),
    ...(typeof raw.signature === 'string' ? { signature: raw.signature } : {}),
    sent: body as unknown as CatalogBody,
    skipped: Object.freeze(skipped),
    catalog: Object.freeze({
      schema: APP_CATALOG_SCHEMA,
      source: body.source,
      sequence: body.sequence,
      issuedAt: body.issuedAt,
      ...(body.expiresAt === undefined ? {} : { expiresAt: body.expiresAt }),
      apps: Object.freeze(apps),
      revoked: Object.freeze(revoked as CatalogRevocation[]),
    }),
  })
}

function skippedEntry(raw: unknown, index: number): SkippedEntry {
  const { id, version } = isRecord(raw) ? raw : {}
  return Object.freeze({
    index,
    ...(isAppId(id) ? { id } : {}),
    ...(isSemver(version) ? { version } : {}),
  })
}

function signatureValid(signed: SignedCatalog, key: CatalogKey): boolean {
  if (signed.signature === undefined) return false
  try {
    const raw = Buffer.from(key.publicKey, 'base64')
    if (raw.length !== 32) return false
    const publicKey = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') },
      format: 'jwk',
    })
    const signature = Buffer.from(signed.signature, 'base64')
    return (
      signature.length === 64 &&
      verify(null, catalogSigningPayload(signed.sent), publicKey, signature)
    )
  } catch {
    return false
  }
}

type VerifiedCatalog = Readonly<{
  catalog: CatalogBody
  /** The key that signed it; undefined for a source without keys (its apps are unverified). */
  keyId?: string
  /** True when a key the source trusts signed it. */
  verified: boolean
  digest: string
  /** Entries left out of `catalog` because this ADEA can't read them. */
  skipped: readonly SkippedEntry[]
}>

export type CatalogVerification =
  | Readonly<{ ok: true; value: VerifiedCatalog }>
  | Readonly<{ ok: false; code: CatalogRefusal }>

/**
 * Verifies a fetched catalog for one source. `lastSequence` is the highest sequence this machine
 * has accepted from that source (persisted by the caller); a lower one is a replay.
 *
 * With no `keys` the catalog is read unsigned: structure and source only, since an unsigned
 * catalog's dates and sequence prove nothing. With keys, a missing or wrong signature is refused.
 */
export function verifyCatalog(
  raw: unknown,
  options: Readonly<{
    /** The source the catalog must name; omitted for a pasted link, whose id its author can't know. */
    source?: string
    keys: readonly CatalogKey[]
    now?: number
    lastSequence?: number
    /** Digest accepted at that sequence, when recorded by this version of the host. */
    lastDigest?: string
    /** For publishing: one entry that can't be read refuses the catalog. */
    everyEntry?: boolean
  }>
): CatalogVerification {
  const signed = parseSignedCatalog(raw)
  if (!signed || (options.everyEntry && signed.skipped.length > 0))
    return { ok: false, code: 'catalog_invalid' }
  if (options.source !== undefined && signed.catalog.source !== options.source)
    return { ok: false, code: 'wrong_source' }
  if (options.keys.length === 0) {
    if (options.lastSequence !== undefined) return { ok: false, code: 'signature_invalid' }
    // With no entry it can read and no signature, nothing says this is a catalog at all.
    if (signed.catalog.apps.length === 0 && signed.skipped.length > 0)
      return { ok: false, code: 'catalog_invalid' }
    const { catalog, skipped } = signed
    return {
      ok: true,
      value: { catalog, verified: false, digest: catalogDigest(catalog), skipped },
    }
  }
  if (signed.keyId === undefined) return { ok: false, code: 'signature_invalid' }
  const key = options.keys.find((candidate) => candidate.keyId === signed.keyId)
  if (!key) return { ok: false, code: 'untrusted_key' }
  if (!signatureValid(signed, key)) return { ok: false, code: 'signature_invalid' }
  const now = options.now ?? Date.now()
  const issued = Date.parse(signed.catalog.issuedAt)
  if (issued - ISSUED_SKEW_MS > now) return { ok: false, code: 'not_yet_valid' }
  const { expiresAt } = signed.catalog
  if (expiresAt !== undefined && Date.parse(expiresAt) <= now) return { ok: false, code: 'expired' }
  const digest = catalogDigest(signed.sent)
  if (
    options.lastSequence !== undefined &&
    (signed.catalog.sequence < options.lastSequence ||
      (signed.catalog.sequence === options.lastSequence &&
        options.lastDigest !== undefined &&
        digest !== options.lastDigest))
  )
    return { ok: false, code: 'rolled_back' }
  return {
    ok: true,
    value: {
      catalog: signed.catalog,
      keyId: signed.keyId,
      verified: true,
      digest,
      skipped: signed.skipped,
    },
  }
}

/** Whether a catalog revokes this exact installed version. */
export function isRevoked(
  catalog: Pick<CatalogBody, 'revoked'>,
  id: string,
  version: string
): CatalogRevocation | null {
  return (
    catalog.revoked.find(
      (entry) => entry.id === id && (entry.version === undefined || entry.version === version)
    ) ?? null
  )
}

/**
 * The newest entry for an app that this Adea can run and that is not revoked, or null.
 */
export function latestEntry(
  catalog: CatalogBody,
  id: string,
  adeaVersion: string,
  additionallyRevoked?: (entry: CatalogEntry) => boolean
): CatalogEntry | null {
  let best: CatalogEntry | null = null
  for (const entry of catalog.apps) {
    if (entry.id !== id) continue
    if (compareSemver(entry.minAdea, adeaVersion) > 0) continue
    if (isRevoked(catalog, entry.id, entry.version) || additionallyRevoked?.(entry)) continue
    if (!best || compareSemver(entry.version, best.version) > 0) best = entry
  }
  return best
}

/** The most an icon a catalog points at may weigh. */
export const MAX_CATALOG_ICON_BYTES = 128 * 1024

/** Resolves an entry's archive URL against the catalog's own URL. */
export function archiveUrl(entry: CatalogEntry, catalogUrl: string): string {
  return downloadableUrl(new URL(entry.url, catalogUrl))
}

/** An https URL (or loopback http, for an author serving a build locally), or a throw. */
export function downloadableUrl(url: URL): string {
  if (url.protocol !== 'https:' && !isLoopbackHttp(url)) throw new Error('URL must be https')
  if (url.username || url.password) throw new Error('URL must not carry credentials')
  return url.toString()
}

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === '[::1]')
}
