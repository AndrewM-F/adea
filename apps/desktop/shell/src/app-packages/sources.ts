// Where installable apps come from. A source is a signed catalog at an HTTPS URL plus the keys it
// signs with. Adea's own sources are compiled in; an admin can add private or enterprise sources
// (their URL, their public key, and a read token). Tokens live in the OS credential store, never in
// the sources file, and are sent only to the source's own origin (fetch.ts).
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { VaultKeyStore } from '../dev-runtime/vault'
import { writeFileDurably } from '../durable-file'
import type { CatalogKey } from './catalog'
import type { SourceAuth } from './fetch'

type AppSourceKind = 'adea' | 'private'

/** How a source's token is presented. GitLab registries take `PRIVATE-TOKEN` or `DEPLOY-TOKEN`. */
type AppSourceAuthScheme = 'private-token' | 'deploy-token' | 'bearer'

export type AppSource = Readonly<{
  id: string
  name: string
  kind: AppSourceKind
  catalogUrl: string
  keys: readonly CatalogKey[]
  /** Present when the source needs a token to read its catalog and archives. */
  auth?: AppSourceAuthScheme
}>

/**
 * Adea's catalog signing keys. Empty until the release key is published; until then the Adea
 * source shows as not set up and nothing installs from it (the same gate the Cortana add-on uses).
 */
const ADEA_APP_CATALOG_KEYS: readonly CatalogKey[] = Object.freeze([])

export function builtInAppSources(releaseBase: string): readonly AppSource[] {
  return Object.freeze([
    Object.freeze({
      id: 'adea',
      name: 'Adea',
      kind: 'adea' as const,
      catalogUrl: new URL('apps/catalog.v1.json', releaseBase).toString(),
      keys: ADEA_APP_CATALOG_KEYS,
    }),
  ])
}

const SOURCE_ID = /^[a-z0-9][a-z0-9-]{0,39}$/
const KEY_ID = /^[a-z0-9][a-z0-9.-]{1,63}$/
const APP_SOURCE_TOKEN_SERVICE = 'com.adea.desktop.app-sources'

type SourcesFile = Readonly<{ schemaVersion: 1; sources: readonly AppSource[] }>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Validates a source an admin entered or the sources file holds. */
export function parseAppSource(raw: unknown): AppSource | null {
  if (!isRecord(raw)) return null
  if (typeof raw.id !== 'string' || !SOURCE_ID.test(raw.id) || raw.id === 'adea') return null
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
  if (!Array.isArray(raw.keys) || raw.keys.length === 0 || raw.keys.length > 4) return null
  const keys: CatalogKey[] = []
  for (const key of raw.keys) {
    if (!isRecord(key) || typeof key.keyId !== 'string' || !KEY_ID.test(key.keyId)) return null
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

export function createAppSourceStore(
  options: Readonly<{ root: string; builtIn: readonly AppSource[]; vault: VaultKeyStore }>
) {
  const file = join(options.root, 'sources.json')

  function added(): readonly AppSource[] {
    if (!existsSync(file)) return []
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as SourcesFile
      if (raw.schemaVersion !== 1 || !Array.isArray(raw.sources)) return []
      return raw.sources.flatMap((source) => {
        const parsed = parseAppSource(source)
        return parsed ? [parsed] : []
      })
    } catch {
      return []
    }
  }

  function write(sources: readonly AppSource[]): void {
    writeFileDurably(file, `${JSON.stringify({ schemaVersion: 1, sources }, null, 2)}\n`)
  }

  return Object.freeze({
    list(): readonly AppSource[] {
      return [...options.builtIn, ...added()]
    },
    get(id: string): AppSource | undefined {
      return this.list().find((source) => source.id === id)
    },
    /** Adds or replaces a private source; the token, when given, goes to the credential store. */
    add(source: AppSource, token: string | null): void {
      if (options.builtIn.some((builtIn) => builtIn.id === source.id))
        throw new Error('source_reserved')
      write([...added().filter((existing) => existing.id !== source.id), source])
      if (token) options.vault.set(APP_SOURCE_TOKEN_SERVICE, source.id, Buffer.from(token, 'utf8'))
    },
    remove(id: string): void {
      write(added().filter((existing) => existing.id !== id))
      options.vault.delete(APP_SOURCE_TOKEN_SERVICE, id)
    },
    /** The header to send to the source's origin, or null when it needs none (or has none yet). */
    auth(source: AppSource): SourceAuth | null {
      if (!source.auth) return null
      const token = options.vault.get(APP_SOURCE_TOKEN_SERVICE, source.id)?.toString('utf8')
      if (!token) return null
      if (source.auth === 'private-token') return { header: 'PRIVATE-TOKEN', value: token }
      if (source.auth === 'deploy-token') return { header: 'DEPLOY-TOKEN', value: token }
      return { header: 'Authorization', value: `Bearer ${token}` }
    },
  })
}
