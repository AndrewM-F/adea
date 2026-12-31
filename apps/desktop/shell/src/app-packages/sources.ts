// Where installable apps come from. A source is a catalog at an HTTPS URL, plus the keys it signs
// with when it signs. Adea and Community require signing keys, and the Third-party index is
// unsigned. Added sources can provide public keys and a read token. Apps from a source without
// keys are unverified. Tokens live in the OS credential store, never in the
// sources file, and are sent only to the source's own origin (fetch.ts).
import { createHash } from 'node:crypto'
import { statSync } from 'node:fs'
import { join } from 'node:path'

import type { VaultKeyStore } from '../dev-runtime/vault'
import { openStateFile } from '../state-file'
import type { CatalogKey } from './catalog'
import type { SourceAuth } from './fetch'
import { THIRD_PARTY_SOURCE_ID } from './third-party-origin'
import { isRecord } from '../is-record'

type AppSourceKind = 'adea' | 'community' | 'third-party' | 'private'

/** How a source's token is presented. GitLab registries take `PRIVATE-TOKEN` or `DEPLOY-TOKEN`. */
type AppSourceAuthScheme = 'private-token' | 'deploy-token' | 'bearer'

export type AppSource = Readonly<{
  id: string
  name: string
  kind: AppSourceKind
  catalogUrl: string
  /** Empty for an unsigned source. Adea and Community require keys. */
  keys: readonly CatalogKey[]
  /** Present when the source needs a token to read its catalog and archives. */
  auth?: AppSourceAuthScheme
}>

/** Add a successor before a planned rotation. Remove retired keys from this list. */
const ADEA_APP_CATALOG_KEYS: readonly CatalogKey[] = Object.freeze([
  Object.freeze({
    keyId: 'adea-2026-12',
    publicKey: '9hH6yn1zgtQMjCM4Uz93qQmcojrsDccserFU6goou6Q=',
  }),
])

const COMMUNITY_KEY_ID = 'community-2026-12'
const COMMUNITY_PUBLIC_KEY = '2HWQa6m2GsqcIxmBRgzsCZ1kddOQqOshtxoj/Dygppc='

/**
 * The key the community catalog (apps ported from open-source plugins, built from
 * gitlab.com/adea-ai/misc/community) is signed with. The signature proves the catalog and its
 * archives are the ones Adea published; it does not mean anyone reviewed the apps, so they stay
 * unverified and install after the full-access warning.
 */
const COMMUNITY_APP_CATALOG_KEYS: readonly CatalogKey[] = Object.freeze([
  Object.freeze({ keyId: COMMUNITY_KEY_ID, publicKey: COMMUNITY_PUBLIC_KEY }),
])

export const COMMUNITY_SOURCE_ID = 'community'

export function builtInAppSources(releaseBase: string): readonly AppSource[] {
  return Object.freeze([
    Object.freeze({
      id: 'adea',
      name: 'Adea',
      kind: 'adea' as const,
      catalogUrl: new URL('apps/catalog.v1.json', releaseBase).toString(),
      keys: ADEA_APP_CATALOG_KEYS,
    }),
    Object.freeze({
      id: COMMUNITY_SOURCE_ID,
      name: 'Community',
      kind: 'community' as const,
      catalogUrl: new URL('apps/community/catalog.v1.json', releaseBase).toString(),
      keys: COMMUNITY_APP_CATALOG_KEYS,
    }),
    Object.freeze({
      id: THIRD_PARTY_SOURCE_ID,
      name: 'Third-party',
      kind: 'third-party' as const,
      catalogUrl: new URL('apps/third-party/catalog.v1.json', releaseBase).toString(),
      keys: Object.freeze([]),
    }),
  ])
}

const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
/**
 * Source ids no catalog source can take: installs from a package link and from a local folder are
 * recorded under these.
 */
export const LINK_SOURCE_ID = 'link'
export const LOCAL_SOURCE_ID = 'local'
const RESERVED_SOURCE_IDS: readonly string[] = [
  'adea',
  COMMUNITY_SOURCE_ID,
  THIRD_PARTY_SOURCE_ID,
  LINK_SOURCE_ID,
  LOCAL_SOURCE_ID,
]
const KEY_ID = /^[a-z0-9][a-z0-9.-]{1,63}$/
export const APP_SOURCE_TOKEN_SERVICE = 'com.adea.desktop.app-sources'

/** Validates a source an admin entered or the sources file holds. */
export function parseAppSource(raw: unknown): AppSource | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== 'string' || !SOURCE_ID.test(raw.id) || RESERVED_SOURCE_IDS.includes(raw.id))
    return null
  if (typeof raw.name !== 'string' || raw.name.trim() === '' || raw.name.length > 40) return null
  if (raw.kind !== 'private') return null
  if (typeof raw.catalogUrl !== 'string') return null
  let url: URL
  try {
    url = new URL(raw.catalogUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) return null
  const rawKeys = raw.keys ?? []
  if (!Array.isArray(rawKeys) || rawKeys.length > 4) return null
  const keys: CatalogKey[] = []
  for (const key of rawKeys) {
    if (!isRecord(key) || typeof key.keyId !== 'string' || !KEY_ID.test(key.keyId)) return null
    if (keys.some((existing) => existing.keyId === key.keyId)) return null
    if (typeof key.publicKey !== 'string' || Buffer.from(key.publicKey, 'base64').length !== 32)
      return null
    keys.push(Object.freeze({ keyId: key.keyId, publicKey: key.publicKey }))
  }
  if (
    raw.auth !== undefined &&
    raw.auth !== 'private-token' &&
    raw.auth !== 'deploy-token' &&
    raw.auth !== 'bearer'
  )
    return null
  return Object.freeze({
    id: raw.id,
    name: raw.name.trim(),
    kind: 'private',
    catalogUrl: url.toString(),
    keys: Object.freeze(keys),
    ...(raw.auth ? { auth: raw.auth } : {}),
  })
}

/**
 * An unsigned source for a catalog link someone pasted: its id comes from the host and the URL, so
 * adding the same link twice replaces the first.
 */
export function sourceFromCatalogLink(link: string): AppSource | null {
  let url: URL
  try {
    url = new URL(link)
  } catch {
    return null
  }
  const host = url.hostname
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 30)
  const digest = createHash('sha256').update(url.toString()).digest('hex').slice(0, 8)
  return parseAppSource({
    id: `${host || 'source'}-${digest}`.replace(/^-+/, ''),
    name: url.hostname.slice(0, 40),
    kind: 'private',
    catalogUrl: url.toString(),
  })
}

const parsed = (entries: readonly unknown[]) =>
  entries.flatMap((entry) => parseAppSource(entry) ?? [])
const without = (entries: readonly unknown[], id: string) =>
  entries.filter((entry) => parseAppSource(entry)?.id !== id)

export function createAppSourceStore(
  options: Readonly<{ root: string; builtIn: readonly AppSource[]; vault: VaultKeyStore }>
) {
  const file = join(options.root, 'sources.json')
  let listCache: Readonly<{ stamp: string; sources: readonly AppSource[] }> | undefined

  /** The sources file's identity; an unchanged file keeps its parsed sources. */
  function listStamp(): string {
    try {
      const stat = statSync(file)
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
    } catch {
      return 'missing'
    }
  }

  function listSources(): readonly AppSource[] {
    const stamp = listStamp()
    if (listCache?.stamp === stamp) return listCache.sources
    const sources = Object.freeze([...options.builtIn, ...parsed(saved().entries)])
    listCache = { stamp, sources }
    return sources
  }

  /** The saved entries, also the ones this ADEA doesn't understand, and the way to replace them. */
  function saved() {
    const state = openStateFile(file, {
      label: 'The app sources',
      versionKey: 'schemaVersion',
      newest: 1,
    })
    const entries = state.value?.sources
    const known = state.value?.schemaVersion === 1 && Array.isArray(entries)
    if (state.value && !known) state.markDamaged()
    return {
      entries: known ? (entries as unknown[]) : [],
      write: (sources: readonly unknown[]) =>
        state.write(`${JSON.stringify({ schemaVersion: 1, sources }, null, 2)}\n`),
    }
  }

  return Object.freeze({
    list(): readonly AppSource[] {
      return [...listSources()]
    },
    get(id: string): AppSource | undefined {
      return listSources().find((source) => source.id === id)
    },
    /** Adds or replaces a private source; the token, when given, goes to the credential store. */
    add(source: AppSource, token: string | null): void {
      if (options.builtIn.some((builtIn) => builtIn.id === source.id))
        throw new Error('source_reserved')
      listCache = undefined
      const { entries, write } = saved()
      const existing = parsed(entries).find((item) => item.id === source.id)
      // A saved token goes before a new address is saved, so it is never sent there. One may also
      // be left from a source whose entry was lost.
      if (
        existing
          ? new URL(existing.catalogUrl).origin !== new URL(source.catalogUrl).origin ||
            existing.auth !== source.auth
          : source.auth
      )
        options.vault.delete(APP_SOURCE_TOKEN_SERVICE, source.id)
      write([...without(entries, source.id), source])
      if (token) options.vault.set(APP_SOURCE_TOKEN_SERVICE, source.id, Buffer.from(token, 'utf8'))
    },
    remove(id: string): void {
      if (options.builtIn.some((builtIn) => builtIn.id === id)) throw new Error('source_reserved')
      listCache = undefined
      const { entries, write } = saved()
      write(without(entries, id))
      options.vault.delete(APP_SOURCE_TOKEN_SERVICE, id)
    },
    /** The header to send to the source's origin, or null when it needs none (or has none yet). */
    auth(source: AppSource): SourceAuth | null {
      if (!source.auth) return null
      let token: string | undefined
      try {
        token = options.vault.get(APP_SOURCE_TOKEN_SERVICE, source.id)?.toString('utf8')
      } catch {
        // The credential store didn't answer: this source needs its token; the others still list.
      }
      if (!token) return null
      if (source.auth === 'private-token') return { header: 'PRIVATE-TOKEN', value: token }
      if (source.auth === 'deploy-token') return { header: 'DEPLOY-TOKEN', value: token }
      return { header: 'Authorization', value: `Bearer ${token}` }
    },
  })
}
