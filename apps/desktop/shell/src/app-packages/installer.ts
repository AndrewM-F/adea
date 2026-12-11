// Installs, updates, checks and removes App Library apps on this machine.
//
// Layout under <data>/apps:
//   installed.json            which version of which app is installed, from where, with what grants,
//                             and the SHA-256 of every file it holds; plus each source's highest
//                             accepted catalog sequence
//   packages/<id>/<version>/  the unpacked app, never written after install
//   data/<id>/                the app's own data (kept on uninstall unless the user removes it)
//   tmp/                      downloads and unpacks in progress, cleared on start
//
// An install is: download into tmp (size and SHA-256 held to the signed catalog entry as the bytes
// stream) -> unpack with tar.ts's guards -> `adea-app.json` must hash to the entry's manifestSha256
// and agree with the entry (id, version, kind, permissions) -> hash every file -> rename into
// packages/ -> record it. An update installs beside the running version and switches the record;
// the old folder goes only after the switch, so a failed update leaves the old version in place.
import { createHash, randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { join } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { archiveUrl, type CatalogEntry } from './catalog'
import { downloadToFile, type SourceAuth, type SourceFetchOptions } from './fetch'
import {
  APP_MANIFEST_FILE,
  type AppManifest,
  type AppPermissionGrant,
  isAppId,
  isManifestRefusal,
  isPackagePath,
  parseAppManifest,
} from './manifest'
import { unpackTarGz } from './tar'

export type InstalledFile = Readonly<{ sha256: string; bytes: number }>

export type InstalledApp = Readonly<{
  id: string
  version: string
  source: string
  sha256: string
  manifestSha256: string
  installedAt: string
  /** The permissions the user approved; a subset of the manifest's. */
  grants: readonly AppPermissionGrant[]
  manifest: AppManifest
  files: Readonly<Record<string, InstalledFile>>
}>

type StateFile = {
  schemaVersion: 1
  apps: Record<string, InstalledApp>
  sequences: Record<string, number>
  /** Default apps the user removed; never reinstalled by themselves. */
  removedDefaults: string[]
}

export type InstallRefusal =
  | 'download_failed'
  | 'archive_mismatch'
  | 'archive_invalid'
  | 'manifest_mismatch'
  | 'manifest_invalid'
  | 'grants_invalid'
  | 'busy'

export class InstallError extends Error {
  constructor(
    readonly code: InstallRefusal,
    detail?: string
  ) {
    super(detail ? `${code}: ${detail}` : code)
  }
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

function hashTree(dir: string, paths: readonly string[]): Record<string, InstalledFile> {
  const files: Record<string, InstalledFile> = {}
  for (const path of paths.toSorted()) {
    const data = readFileSync(join(dir, ...path.split('/')))
    files[path] = { sha256: sha256(data), bytes: data.length }
  }
  return files
}

export function createAppInstaller(
  options: Readonly<{
    root: string
    fetch?: typeof fetch
    now?: () => Date
    /** Upper bound on files per package. */
    maxFiles?: number
  }>
) {
  const stateFile = join(options.root, 'installed.json')
  const packagesRoot = join(options.root, 'packages')
  const dataRoot = join(options.root, 'data')
  const tmpRoot = join(options.root, 'tmp')
  const busy = new Set<string>()
  // Per-file verification is cached by size + mtime so a launch rehashes only what changed.
  const verifiedStamp = new Map<string, string>()

  function readState(): StateFile {
    if (!existsSync(stateFile))
      return { schemaVersion: 1, apps: {}, sequences: {}, removedDefaults: [] }
    const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as StateFile
    if (raw.schemaVersion !== 1) throw new Error('installed.json: unknown schema')
    raw.removedDefaults ??= []
    return raw
  }

  function writeState(state: StateFile): void {
    writeFileDurably(stateFile, `${JSON.stringify(state, null, 2)}\n`)
  }

  function packageDir(id: string, version: string): string {
    if (!isAppId(id)) throw new Error('invalid app id')
    return join(packagesRoot, id, version)
  }

  /** Clears unfinished work a crash left behind. Call once at start. */
  function recover(): void {
    rmSync(tmpRoot, { recursive: true, force: true })
    mkdirSync(tmpRoot, { recursive: true, mode: 0o700 })
    // Package folders no record points at are leftovers of an interrupted update.
    const state = readState()
    if (!existsSync(packagesRoot)) return
    for (const id of safeList(packagesRoot)) {
      const keep = state.apps[id]?.version
      for (const version of safeList(join(packagesRoot, id)))
        if (version !== keep)
          rmSync(join(packagesRoot, id, version), { recursive: true, force: true })
      if (!keep) rmSync(join(packagesRoot, id), { recursive: true, force: true })
    }
  }

  async function install(
    input: Readonly<{
      entry: CatalogEntry
      source: string
      catalogUrl: string
      auth: SourceAuth | null
      grants: readonly AppPermissionGrant[]
      onProgress?: (bytes: number, total: number) => void
    }>
  ): Promise<InstalledApp> {
    const { entry } = input
    if (busy.has(entry.id)) throw new InstallError('busy')
    if (!input.grants.every((grant) => entry.permissions.includes(grant)))
      throw new InstallError('grants_invalid')
    busy.add(entry.id)
    const work = join(tmpRoot, `${entry.id}-${randomBytes(6).toString('hex')}`)
    try {
      mkdirSync(work, { recursive: true, mode: 0o700 })
      const archive = join(work, 'archive.tar.gz')
      const url = archiveUrl(entry, input.catalogUrl)
      const fetchOptions: SourceFetchOptions = {
        fetch: options.fetch,
        auth: input.auth,
        authOrigin: new URL(input.catalogUrl).origin,
        timeoutMs: 15 * 60 * 1000,
        maxBytes: entry.bytes,
      }
      let downloaded: Readonly<{ bytes: number; sha256: string }>
      try {
        downloaded = await downloadToFile(url, archive, {
          ...fetchOptions,
          onProgress: (bytes) => input.onProgress?.(bytes, entry.bytes),
        })
      } catch (error) {
        throw new InstallError('download_failed', (error as Error).message)
      }
      if (downloaded.bytes !== entry.bytes || downloaded.sha256 !== entry.sha256)
        throw new InstallError('archive_mismatch')

      const unpacked = join(work, 'package')
      let files: readonly { path: string }[]
      try {
        files = await unpackTarGz(archive, unpacked, {
          maxBytes: entry.unpackedBytes,
          maxFiles: options.maxFiles ?? 50_000,
        })
      } catch (error) {
        throw new InstallError('archive_invalid', (error as Error).message)
      }
      rmSync(archive, { force: true })

      const manifestPath = join(unpacked, APP_MANIFEST_FILE)
      if (!existsSync(manifestPath)) throw new InstallError('manifest_invalid', 'missing')
      const manifestBytes = readFileSync(manifestPath)
      if (sha256(manifestBytes) !== entry.manifestSha256)
        throw new InstallError('manifest_mismatch')
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(manifestBytes.toString('utf8'))
      } catch {
        throw new InstallError('manifest_invalid', 'json')
      }
      const manifest = parseAppManifest(parsedJson)
      if (isManifestRefusal(manifest)) throw new InstallError('manifest_invalid', manifest.field)
      const samePermissions =
        manifest.permissions.length === entry.permissions.length &&
        manifest.permissions.every((grant) => entry.permissions.includes(grant))
      if (
        manifest.id !== entry.id ||
        manifest.version !== entry.version ||
        manifest.kind !== entry.kind ||
        !samePermissions
      )
        throw new InstallError('manifest_mismatch')
      const paths = files.map((file) => file.path)
      const required = [manifest.module?.entry, manifest.sidecar?.command[0], manifest.icon].filter(
        (path): path is string => path !== undefined
      )
      for (const path of required)
        if (!isPackagePath(path) || !paths.includes(path))
          throw new InstallError('manifest_invalid', `missing ${path}`)

      const record: InstalledApp = Object.freeze({
        id: entry.id,
        version: entry.version,
        source: input.source,
        sha256: entry.sha256,
        manifestSha256: entry.manifestSha256,
        installedAt: (options.now?.() ?? new Date()).toISOString(),
        grants: Object.freeze([...input.grants]),
        manifest,
        files: hashTree(unpacked, paths),
      })

      const target = packageDir(entry.id, entry.version)
      rmSync(target, { recursive: true, force: true })
      mkdirSync(join(packagesRoot, entry.id), { recursive: true, mode: 0o755 })
      renameSync(unpacked, target)

      const state = readState()
      const previous = state.apps[entry.id]
      state.apps[entry.id] = record
      state.removedDefaults = state.removedDefaults.filter((id) => id !== entry.id)
      writeState(state)
      mkdirSync(join(dataRoot, entry.id), { recursive: true, mode: 0o700 })
      if (previous && previous.version !== entry.version)
        rmSync(packageDir(entry.id, previous.version), { recursive: true, force: true })
      return record
    } finally {
      rmSync(work, { recursive: true, force: true })
      busy.delete(entry.id)
    }
  }

  return Object.freeze({
    recover,
    install,
    list(): readonly InstalledApp[] {
      return Object.values(readState().apps)
    },
    get(id: string): InstalledApp | undefined {
      return readState().apps[id]
    },
    packageDir,
    dataDir(id: string): string {
      if (!isAppId(id)) throw new Error('invalid app id')
      return join(dataRoot, id)
    },
    lastSequence(source: string): number | undefined {
      return readState().sequences[source]
    },
    recordSequence(source: string, sequence: number): void {
      const state = readState()
      if ((state.sequences[source] ?? -1) >= sequence) return
      state.sequences[source] = sequence
      writeState(state)
    },
    removedDefaults(): readonly string[] {
      return readState().removedDefaults
    },
    /** Narrows or widens grants within what the manifest asks for. */
    setGrants(id: string, grants: readonly AppPermissionGrant[]): InstalledApp {
      const state = readState()
      const app = state.apps[id]
      if (!app) throw new Error('not_installed')
      if (!grants.every((grant) => app.manifest.permissions.includes(grant)))
        throw new InstallError('grants_invalid')
      const next = { ...app, grants: Object.freeze([...grants]) }
      state.apps[id] = next
      writeState(state)
      return next
    },
    /**
     * Rehashes an installed app's files (only those whose size or mtime moved since the last check)
     * and reports the first that no longer matches. Run before every load.
     */
    verify(id: string): Readonly<{ ok: true } | { ok: false; path: string }> {
      const app = readState().apps[id]
      if (!app) return { ok: false, path: '' }
      const dir = packageDir(app.id, app.version)
      for (const [path, expected] of Object.entries(app.files)) {
        const full = join(dir, ...path.split('/'))
        let stamp: string
        try {
          const stat = statSync(full)
          if (!stat.isFile() || stat.size !== expected.bytes) return { ok: false, path }
          stamp = `${app.version}:${stat.size}:${stat.mtimeMs}`
        } catch {
          return { ok: false, path }
        }
        const key = `${id}/${path}`
        if (verifiedStamp.get(key) === stamp) continue
        if (sha256(readFileSync(full)) !== expected.sha256) return { ok: false, path }
        verifiedStamp.set(key, stamp)
      }
      return { ok: true }
    },
    /** Removes the app's package and record; its data folder goes too unless kept. */
    uninstall(id: string, options_: Readonly<{ keepData: boolean; wasDefault?: boolean }>): void {
      if (busy.has(id)) throw new InstallError('busy')
      const state = readState()
      if (!state.apps[id]) return
      delete state.apps[id]
      if (options_.wasDefault && !state.removedDefaults.includes(id)) state.removedDefaults.push(id)
      writeState(state)
      rmSync(join(packagesRoot, id), { recursive: true, force: true })
      if (!options_.keepData) rmSync(join(dataRoot, id), { recursive: true, force: true })
      for (const key of verifiedStamp.keys())
        if (key.startsWith(`${id}/`)) verifiedStamp.delete(key)
    },
  })
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
