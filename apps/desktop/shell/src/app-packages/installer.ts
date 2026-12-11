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
//
// A package from a link or a local folder has no catalog entry to hold it to. It is staged first
// (downloaded and unpacked, or copied, into tmp; manifest parsed; every file hashed) so the owner
// consents to exactly what is on disk, then committed the same way. From then on its per-file
// hashes are checked before every load like any other app's.
import { createHash, randomBytes } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'

import { writeFileDurably } from '../durable-file'
import { archiveUrl, downloadableUrl, type CatalogEntry } from './catalog'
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
import { THIRD_PARTY_SOURCE_ID, thirdPartyReleaseRepository } from './third-party-origin'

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
  /** The URL or folder of a link, local folder or third-party release install. */
  origin?: string
}>

/** A link or folder package unpacked in tmp, waiting for the owner's consent. */
export type StagedPackage = Readonly<{
  token: string
  manifest: AppManifest
  /** The archive's SHA-256, or for a folder the SHA-256 of its sorted file list and hashes. */
  sha256: string
  manifestSha256: string
  bytes: number
  unpackedBytes: number
  /** The link's URL or the folder's path. */
  origin: string
  from: 'link' | 'folder'
}>

/** Ceilings for link and folder packages (a catalog sets its own per entry). */
const MAX_LINK_ARCHIVE_BYTES = 256 * 1024 * 1024
const MAX_LOOSE_UNPACKED_BYTES = 1024 * 1024 * 1024
const MAX_LOOSE_FILES = 20_000
/** A staged package nobody answered is dropped after this long. */
const STAGED_TTL_MS = 30 * 60 * 1000
/** Files the author-repo layout copies from the folder root besides `dist/` (as adea-app-pack). */
const FOLDER_DOCS = ['LICENSE', 'NOTICE', 'README.md', 'THIRD_PARTY_NOTICES.md']
const FOLDER_LICENSES = 'licenses'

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
  | 'author_changed'
  | 'archive_invalid'
  | 'manifest_mismatch'
  | 'manifest_invalid'
  | 'grants_invalid'
  | 'busy'
  | 'link_invalid'
  | 'folder_invalid'
  | 'staged_expired'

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

/** One digest for a whole tree: its sorted paths with their hashes. */
function treeDigest(files: Readonly<Record<string, InstalledFile>>): string {
  const hash = createHash('sha256')
  for (const path of Object.keys(files).toSorted())
    hash.update(`${path}\u0000${files[path]!.sha256}\n`)
  return hash.digest('hex')
}

/** Reads and checks `adea-app.json` in an unpacked package, and that its required files exist. */
function readPackageManifest(
  unpacked: string,
  paths: readonly string[],
  expectedSha256?: string
): Readonly<{ manifest: AppManifest; manifestSha256: string }> {
  const manifestPath = join(unpacked, APP_MANIFEST_FILE)
  if (!existsSync(manifestPath)) throw new InstallError('manifest_invalid', 'missing')
  const manifestBytes = readFileSync(manifestPath)
  if (expectedSha256 !== undefined && sha256(manifestBytes) !== expectedSha256)
    throw new InstallError('manifest_mismatch')
  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    throw new InstallError('manifest_invalid', 'json')
  }
  const manifest = parseAppManifest(parsedJson)
  if (isManifestRefusal(manifest)) throw new InstallError('manifest_invalid', manifest.field)
  const required = [
    manifest.module?.entry,
    manifest.module?.css,
    manifest.sidecar?.command[0],
    manifest.icon,
  ].filter((path): path is string => path !== undefined)
  for (const path of required)
    if (!isPackagePath(path) || !paths.includes(path))
      throw new InstallError('manifest_invalid', `missing ${path}`)
  return { manifest, manifestSha256: sha256(manifestBytes) }
}

/**
 * The files a local folder contributes, as package path -> file on disk. An author's repository
 * (a `dist/` folder beside `adea-app.json`) maps `dist/` to the package root and adds the manifest,
 * icon, license texts and docs, as adea-app-pack does; any other folder is the package itself.
 * Hidden entries, `node_modules` and links are left out; nothing outside the folder is read.
 */
function folderFiles(root: string, icon: string | undefined): Map<string, string> {
  const files = new Map<string, string>()
  let bytes = 0
  const add = (path: string, full: string) => {
    if (!isPackagePath(path)) throw new InstallError('folder_invalid', path)
    const stat = lstatSync(full)
    if (!stat.isFile()) return
    bytes += stat.size
    if (bytes > MAX_LOOSE_UNPACKED_BYTES || files.size >= MAX_LOOSE_FILES)
      throw new InstallError('folder_invalid', 'too_large')
    files.set(path, full)
  }
  const walk = (dir: string, prefix: string) => {
    for (const name of readdirSync(dir).toSorted()) {
      if (name.startsWith('.') || name === 'node_modules') continue
      const full = join(dir, name)
      const stat = lstatSync(full)
      const path = prefix ? `${prefix}/${name}` : name
      if (stat.isDirectory()) walk(full, path)
      else if (stat.isFile()) add(path, full)
    }
  }
  const dist = join(root, 'dist')
  if (existsSync(dist) && lstatSync(dist).isDirectory()) {
    add(APP_MANIFEST_FILE, join(root, APP_MANIFEST_FILE))
    for (const name of FOLDER_DOCS) if (existsSync(join(root, name))) add(name, join(root, name))
    if (icon && isPackagePath(icon) && existsSync(join(root, ...icon.split('/'))))
      add(icon, join(root, ...icon.split('/')))
    const licenses = join(root, FOLDER_LICENSES)
    if (existsSync(licenses) && lstatSync(licenses).isDirectory()) walk(licenses, FOLDER_LICENSES)
    walk(dist, '')
  } else walk(root, '')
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

  /** Moves an unpacked, checked package into packages/ and records it as the installed version. */
  function commit(unpacked: string, record: InstalledApp): void {
    const target = packageDir(record.id, record.version)
    rmSync(target, { recursive: true, force: true })
    mkdirSync(join(packagesRoot, record.id), { recursive: true, mode: 0o755 })
    renameSync(unpacked, target)
    const state = readState()
    const previous = state.apps[record.id]
    state.apps[record.id] = record
    state.removedDefaults = state.removedDefaults.filter((id) => id !== record.id)
    writeState(state)
    mkdirSync(join(dataRoot, record.id), { recursive: true, mode: 0o700 })
    for (const key of verifiedStamp.keys())
      if (key.startsWith(`${record.id}/`)) verifiedStamp.delete(key)
    if (previous && previous.version !== record.version)
      rmSync(packageDir(record.id, previous.version), { recursive: true, force: true })
  }

  const staged = new Map<
    string,
    {
      value: StagedPackage
      work: string
      unpacked: string
      files: Record<string, InstalledFile>
      expires: number
    }
  >()

  function now(): number {
    return (options.now?.() ?? new Date()).getTime()
  }

  function dropStaged(token: string): void {
    const entry = staged.get(token)
    staged.delete(token)
    if (entry) rmSync(entry.work, { recursive: true, force: true })
  }

  function pruneStaged(): void {
    for (const [token, entry] of staged) if (entry.expires <= now()) dropStaged(token)
  }

  function keepStaged(
    work: string,
    unpacked: string,
    origin: Readonly<{ from: 'link' | 'folder'; at: string }>,
    archive: Readonly<{ sha256: string; bytes: number }> | undefined
  ): StagedPackage {
    const paths = walkFiles(unpacked)
    const { manifest, manifestSha256 } = readPackageManifest(unpacked, paths)
    const files = hashTree(unpacked, paths)
    const unpackedBytes = Object.values(files).reduce((sum, file) => sum + file.bytes, 0)
    const token = randomBytes(16).toString('hex')
    const value: StagedPackage = Object.freeze({
      token,
      manifest,
      sha256: archive?.sha256 ?? treeDigest(files),
      manifestSha256,
      bytes: archive?.bytes ?? unpackedBytes,
      unpackedBytes,
      origin: origin.at,
      from: origin.from,
    })
    staged.set(token, { value, work, unpacked, files, expires: now() + STAGED_TTL_MS })
    return value
  }

  /** Downloads and unpacks a package archive from a link, for the owner to review. */
  async function stageLink(
    input: Readonly<{ url: string; onProgress?: (bytes: number) => void }>
  ): Promise<StagedPackage> {
    pruneStaged()
    let url: string
    try {
      url = downloadableUrl(new URL(input.url))
    } catch {
      throw new InstallError('link_invalid')
    }
    const work = join(tmpRoot, `link-${randomBytes(6).toString('hex')}`)
    try {
      mkdirSync(work, { recursive: true, mode: 0o700 })
      const archive = join(work, 'archive.tar.gz')
      let downloaded: Readonly<{ bytes: number; sha256: string }>
      try {
        downloaded = await downloadToFile(url, archive, {
          fetch: options.fetch,
          timeoutMs: 15 * 60 * 1000,
          maxBytes: MAX_LINK_ARCHIVE_BYTES,
          onProgress: input.onProgress,
        })
      } catch (error) {
        throw new InstallError('download_failed', (error as Error).message)
      }
      const unpacked = join(work, 'package')
      try {
        await unpackTarGz(archive, unpacked, {
          maxBytes: MAX_LOOSE_UNPACKED_BYTES,
          maxFiles: Math.min(options.maxFiles ?? MAX_LOOSE_FILES, MAX_LOOSE_FILES),
        })
      } catch (error) {
        throw new InstallError('archive_invalid', (error as Error).message)
      }
      rmSync(archive, { force: true })
      return keepStaged(work, unpacked, { from: 'link', at: url }, downloaded)
    } catch (error) {
      rmSync(work, { recursive: true, force: true })
      throw error
    }
  }

  /** Copies a local folder (the owner's own app) into tmp, for the owner to review. */
  function stageFolder(path: string): StagedPackage {
    pruneStaged()
    if (!isAbsolute(path)) throw new InstallError('folder_invalid', 'not absolute')
    let manifestRaw: unknown
    try {
      if (!statSync(path).isDirectory()) throw new Error('not a folder')
      manifestRaw = JSON.parse(readFileSync(join(path, APP_MANIFEST_FILE), 'utf8'))
    } catch {
      throw new InstallError('folder_invalid', 'no adea-app.json')
    }
    const icon =
      typeof manifestRaw === 'object' && manifestRaw !== null
        ? (manifestRaw as { icon?: unknown }).icon
        : undefined
    const work = join(tmpRoot, `folder-${randomBytes(6).toString('hex')}`)
    try {
      const sources = folderFiles(path, typeof icon === 'string' ? icon : undefined)
      const unpacked = join(work, 'package')
      mkdirSync(unpacked, { recursive: true, mode: 0o700 })
      for (const [packagePath, full] of sources) {
        const target = join(unpacked, ...packagePath.split('/'))
        mkdirSync(dirname(target), { recursive: true })
        copyFileSync(full, target)
      }
      return keepStaged(work, unpacked, { from: 'folder', at: path }, undefined)
    } catch (error) {
      rmSync(work, { recursive: true, force: true })
      if (error instanceof InstallError) throw error
      throw new InstallError('folder_invalid', (error as Error).message)
    }
  }

  /** Installs a staged package with the grants the owner approved, under `source`. */
  function commitStaged(
    token: string,
    input: Readonly<{ source: string; grants: readonly AppPermissionGrant[] }>
  ): InstalledApp {
    pruneStaged()
    const entry = staged.get(token)
    if (!entry) throw new InstallError('staged_expired')
    const { value } = entry
    const id = value.manifest.id
    if (busy.has(id)) throw new InstallError('busy')
    if (!input.grants.every((grant) => value.manifest.permissions.includes(grant)))
      throw new InstallError('grants_invalid')
    busy.add(id)
    try {
      // The staged copy is rehashed: what is committed is exactly what the owner reviewed.
      const files = hashTree(entry.unpacked, Object.keys(entry.files))
      if (
        treeDigest(files) !== treeDigest(entry.files) ||
        walkFiles(entry.unpacked).length !== Object.keys(files).length
      )
        throw new InstallError('archive_invalid', 'changed while staged')
      const record: InstalledApp = Object.freeze({
        id,
        version: value.manifest.version,
        source: input.source,
        sha256: value.sha256,
        manifestSha256: value.manifestSha256,
        installedAt: (options.now?.() ?? new Date()).toISOString(),
        grants: Object.freeze([...input.grants]),
        manifest: value.manifest,
        files,
        origin: value.origin,
      })
      commit(entry.unpacked, record)
      return record
    } finally {
      dropStaged(token)
      busy.delete(id)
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
      const thirdParty = input.source === THIRD_PARTY_SOURCE_ID
      if (thirdParty) {
        const repository = thirdPartyReleaseRepository(url)
        const previous = readState().apps[entry.id]
        if (
          !repository ||
          (previous && thirdPartyReleaseRepository(previous.origin) !== repository)
        )
          throw new InstallError('author_changed')
      }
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

      const paths = files.map((file) => file.path)
      const { manifest } = readPackageManifest(unpacked, paths, entry.manifestSha256)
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

      const record: InstalledApp = Object.freeze({
        id: entry.id,
        version: entry.version,
        source: input.source,
        sha256: entry.sha256,
        manifestSha256: entry.manifestSha256,
        ...(thirdParty ? { origin: url } : {}),
        installedAt: (options.now?.() ?? new Date()).toISOString(),
        grants: Object.freeze([...input.grants]),
        manifest,
        files: hashTree(unpacked, paths),
      })

      commit(unpacked, record)
      return record
    } finally {
      rmSync(work, { recursive: true, force: true })
      busy.delete(entry.id)
    }
  }

  return Object.freeze({
    recover,
    install,
    stageLink,
    stageFolder,
    commitStaged,
    /** The staged package for a token, or undefined once it was committed, dropped or expired. */
    staged(token: string): StagedPackage | undefined {
      pruneStaged()
      return staged.get(token)?.value
    },
    discardStaged: dropStaged,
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

/** Every regular file under `dir`, as package paths. */
function walkFiles(dir: string, prefix = ''): string[] {
  return readdirSync(dir)
    .toSorted()
    .flatMap((name) => {
      const full = join(dir, name)
      const stat = lstatSync(full)
      const path = prefix ? `${prefix}/${name}` : name
      if (stat.isDirectory()) return walkFiles(full, path)
      return stat.isFile() ? [path] : []
    })
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir)
  } catch {
    return []
  }
}
