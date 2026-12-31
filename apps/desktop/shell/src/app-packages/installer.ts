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
  closeSync,
  constants,
  copyFileSync,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'

import { writeFileDurably } from '../durable-file'
import { isRecord } from '../is-record'
import { archiveUrl, downloadableUrl, type CatalogEntry, type CatalogRevocation } from './catalog'
import { downloadToFile, SourceFetchError, type SourceAuth, type SourceFetchOptions } from './fetch'
import {
  APP_MANIFEST_FILE,
  type AppManifest,
  type AppPermissionGrant,
  isAppId,
  isManifestRefusal,
  isPackagePath,
  isSemver,
  parseAppManifest,
} from './manifest'
import { UnpackError, unpackTarGz } from './tar'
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
const MAX_MANIFEST_BYTES = 128 * 1024
/** A staged package nobody answered is dropped after this long. */
const STAGED_TTL_MS = 30 * 60 * 1000
/** Files the author-repo layout copies from the folder root besides `dist/` (as adea-app-pack). */
const FOLDER_DOCS = ['LICENSE', 'NOTICE', 'README.md', 'THIRD_PARTY_NOTICES.md']
const FOLDER_LICENSES = 'licenses'

type StateFile = {
  schemaVersion: 1
  apps: Record<string, InstalledApp>
  sequences: Record<string, number>
  /** Optional for state written by older Adea versions. */
  catalogProofs?: Record<
    string,
    Readonly<{ digest: string; revoked: readonly CatalogRevocation[] }>
  >
  catalogChecks?: Record<string, { checkedAt: number; config: string }>
  revokedRemovals?: {
    id: string
    name?: string
    reason: string
    removedByAdea?: true
    /** The App Library has said so; a later removal of the same app is a new entry. */
    seen?: true
  }[]
  /** Default apps the user removed; never reinstalled by themselves. */
  removedDefaults: string[]
  /** The list before this one couldn't be read, and the owner was told. */
  lostListTold?: true
}

export type InstallRefusal =
  | 'download_failed'
  | 'download_stalled'
  | 'cancelled'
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
  | 'disk_full'
  | 'too_large'

export class InstallError extends Error {
  constructor(
    readonly code: InstallRefusal,
    detail?: string
  ) {
    super(detail ? `${code}: ${detail}` : code)
  }
}

/** Whether a write failed because the disk (or the user's share of it) is full. */
export function isDiskFull(error: unknown): boolean {
  const code = isRecord(error) ? error.code : undefined
  return code === 'ENOSPC' || code === 'EDQUOT'
}

/** `code`, unless the step failed for a reason of its own that says nothing about the package. */
function refusalFor(code: InstallRefusal, error: unknown): InstallError {
  if (error instanceof SourceFetchError && error.code === 'stalled')
    return new InstallError('download_stalled')
  if (error instanceof SourceFetchError && error.code === 'cancelled')
    return new InstallError('cancelled')
  return new InstallError(isDiskFull(error) ? 'disk_full' : code, (error as Error).message)
}

/** Whether a download or an unpack stopped because it passed its size limit. */
function isTooLarge(error: unknown): boolean {
  const code = error instanceof SourceFetchError || error instanceof UnpackError ? error.code : ''
  return code === 'too_large' || code === 'archive_too_large'
}

function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

/**
 * Check package-owned path components before opening, and inspect the open file rather than
 * following a final link. The supplied root may have user-managed parents (for example XDG).
 */
export function openRegularFile(
  root: string,
  segments: readonly string[]
): { fd: number; stat: Stats } {
  let path = root
  if (!lstatSync(path).isDirectory()) throw new Error('not a directory')
  for (const segment of segments.slice(0, -1)) {
    path = join(path, segment)
    if (!lstatSync(path).isDirectory()) throw new Error('not a directory')
  }
  path = join(path, segments.at(-1)!)
  if (!lstatSync(path).isFile()) throw new Error('not a file')
  const fd = openSync(
    path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
  )
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile()) throw new Error('not a file')
    return { fd, stat }
  } catch (error) {
    closeSync(fd)
    throw error
  }
}

function hashFile(fd: number, buffer: Buffer): string {
  const hash = createHash('sha256')
  let offset = 0
  for (;;) {
    const bytes = readSync(fd, buffer, 0, buffer.length, offset)
    if (bytes === 0) return hash.digest('hex')
    hash.update(buffer.subarray(0, bytes))
    offset += bytes
  }
}

function hashTree(dir: string, paths: readonly string[]): Record<string, InstalledFile> {
  const files: Record<string, InstalledFile> = Object.create(null)
  const buffer = Buffer.allocUnsafe(64 * 1024)
  for (const path of paths.toSorted()) {
    if (!isPackagePath(path)) throw new InstallError('archive_invalid', 'invalid package path')
    const { fd, stat } = openRegularFile(dir, path.split('/'))
    try {
      files[path] = { sha256: hashFile(fd, buffer), bytes: stat.size }
    } finally {
      closeSync(fd)
    }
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
  if (!paths.includes(APP_MANIFEST_FILE)) throw new InstallError('manifest_invalid', 'missing')
  const manifestBytes = readManifestBytes(unpacked)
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
    manifest.railIcon,
  ].filter((path): path is string => path !== undefined)
  for (const path of required)
    if (!isPackagePath(path) || !paths.includes(path))
      throw new InstallError('manifest_invalid', `missing ${path}`)
  return { manifest, manifestSha256: sha256(manifestBytes) }
}

function readManifestBytes(root: string): Buffer {
  const { fd, stat } = openRegularFile(root, [APP_MANIFEST_FILE])
  try {
    if (stat.size > MAX_MANIFEST_BYTES) throw new InstallError('manifest_invalid', 'too large')
    return readFileSync(fd)
  } finally {
    closeSync(fd)
  }
}

function makeDirectory(path: string, mode: number): void {
  mkdirSync(path, { recursive: true, mode })
  if (!lstatSync(path).isDirectory()) throw new Error('not a directory')
}

/**
 * The files a local folder contributes, as package path -> file on disk. An author's repository
 * (a `dist/` folder beside `adea-app.json`) maps `dist/` to the package root and adds the manifest,
 * icon, license texts and docs, as adea-app-pack does; any other folder is the package itself.
 * Hidden entries, `node_modules` and links are left out; nothing outside the folder is read.
 */
function folderFiles(root: string, icons: readonly string[]): Map<string, string> {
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
    for (const icon of icons) {
      if (!isPackagePath(icon)) continue
      const iconParts = icon.split('/')
      let parent = root
      for (const part of iconParts.slice(0, -1)) {
        parent = join(parent, part)
        if (!existsSync(parent) || !lstatSync(parent).isDirectory())
          throw new InstallError('folder_invalid', 'invalid icon path')
      }
      const iconFile = join(parent, iconParts.at(-1)!)
      if (existsSync(iconFile)) add(icon, iconFile)
    }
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
    /** How long a download may bring nothing in before it is given up. */
    stalledMs?: number
  }>
) {
  const stateFile = join(options.root, 'installed.json')
  const packagesRoot = join(options.root, 'packages')
  const dataRoot = join(options.root, 'data')
  const tmpRoot = join(options.root, 'tmp')
  const busy = new Set<string>()
  // Changes in identity or metadata invalidate a cached hash, even when size and mtime match.
  const verifiedStamp = new Map<string, string>()
  const hashBuffer = Buffer.allocUnsafe(64 * 1024)
  /** Saved records this ADEA can't use: written back as they are, and their packages stay. */
  let unusable: Record<string, unknown> = {}
  /**
   * The parsed list and the file stamp it came from. Warm status, load and install calls read the
   * same file many times; reparsing every unchanged copy is pure work. Atomic saves change the inode,
   * and an in-place edit changes size or timestamps, so a changed file is still read again.
   */
  let cachedState:
    | Readonly<{
        stamp: string
        state: StateFile
        unusable: Record<string, unknown>
      }>
    | undefined

  function stateStamp(): string | undefined {
    try {
      const stat = statSync(stateFile)
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
    } catch {
      return undefined
    }
  }

  /** A copy callers may mutate without changing the cached snapshot. */
  function copyState(state: StateFile): StateFile {
    return {
      ...state,
      apps: { ...state.apps },
      sequences: { ...state.sequences },
      ...(state.catalogProofs ? { catalogProofs: { ...state.catalogProofs } } : {}),
      ...(state.catalogChecks ? { catalogChecks: { ...state.catalogChecks } } : {}),
      ...(state.revokedRemovals ? { revokedRemovals: [...state.revokedRemovals] } : {}),
      removedDefaults: [...state.removedDefaults],
    }
  }

  function readState(): StateFile {
    const stamp = stateStamp()
    if (stamp === undefined) {
      cachedState = undefined
      unusable = {}
      return { schemaVersion: 1, apps: {}, sequences: {}, removedDefaults: [] }
    }
    if (cachedState?.stamp === stamp) {
      unusable = cachedState.unusable
      return copyState(cachedState.state)
    }
    unusable = {}
    const text = readFileSync(stateFile, 'utf8')
    let raw: unknown
    try {
      raw = JSON.parse(text)
    } catch {
      raw = undefined
    }
    if (isRecord(raw) && raw.schemaVersion === 1) {
      const state = raw as StateFile
      const apps = isRecord(raw.apps) ? raw.apps : {}
      state.apps = Object.fromEntries(
        Object.entries(apps).filter((entry): entry is [string, InstalledApp] =>
          isInstalledRecord(entry[0], entry[1])
        )
      )
      unusable = Object.fromEntries(Object.entries(apps).filter(([id]) => !(id in state.apps)))
      if (!isRecord(raw.sequences)) state.sequences = {}
      if (!Array.isArray(raw.removedDefaults)) state.removedDefaults = []
      cachedState = { stamp, state: copyState(state), unusable: { ...unusable } }
      return state
    }
    // Damaged, or written by a newer Adea: set aside rather than keep Adea from starting. The apps
    // install again and find their data.
    cachedState = undefined
    renameSync(stateFile, `${stateFile}.damaged`)
    return { schemaVersion: 1, apps: {}, sequences: {}, removedDefaults: [] }
  }

  function writeState(state: StateFile): void {
    const saved = { ...state, apps: { ...unusable, ...state.apps } }
    writeFileDurably(stateFile, `${JSON.stringify(saved, null, 2)}\n`)
    // Another writer may atomically replace the file before a stamp could be taken; load the
    // actual file on the next read and cache that instead of stamping this saved copy.
    cachedState = undefined
  }

  function packageDir(id: string, version: string): string {
    if (!isAppId(id) || !isSemver(version)) throw new Error('invalid package identity')
    return join(packagesRoot, id, version)
  }

  /** Clears unfinished work a crash left behind. Call once at start. */
  function recover(): void {
    removeLeftover(tmpRoot)
    makeDirectory(tmpRoot, 0o700)
    // Package folders no record points at are leftovers of an interrupted update.
    const state = readState()
    if (!existsSync(packagesRoot)) return
    // After a damaged list, an app's package may be the only copy of it left.
    const listLost = existsSync(`${stateFile}.damaged`)
    for (const id of safeList(packagesRoot)) {
      const app = state.apps[id]
      if (!app && (listLost || id in unusable)) continue
      const parent = join(packagesRoot, id)
      const versions = safeList(parent)
      if (
        app &&
        isAppId(id) &&
        isSemver(app.version) &&
        versions.includes(`.${app.version}.previous`)
      ) {
        const target = packageDir(id, app.version)
        const previous = join(parent, `.${app.version}.previous`)
        if (!verifyPackage(app).ok) {
          rmSync(target, { recursive: true, force: true })
          renameSync(previous, target)
        }
      }
      for (const version of versions)
        if (version !== app?.version) removeLeftover(join(parent, version))
      if (!app) removeLeftover(parent)
    }
  }

  /** Moves an unpacked, checked package into packages/ and records it as the installed version. */
  function commit(unpacked: string, record: InstalledApp): void {
    const target = packageDir(record.id, record.version)
    makeDirectory(packagesRoot, 0o755)
    makeDirectory(join(packagesRoot, record.id), 0o755)
    makeDirectory(dataRoot, 0o700)
    makeDirectory(join(dataRoot, record.id), 0o700)
    const state = readState()
    const previous = state.apps[record.id]
    const backup = join(packagesRoot, record.id, `.${record.version}.previous`)
    const replacing = existsSync(target)
    if (replacing) {
      rmSync(backup, { recursive: true, force: true })
      renameSync(target, backup)
    }
    try {
      renameSync(unpacked, target)
      state.apps[record.id] = record
      state.removedDefaults = state.removedDefaults.filter((id) => id !== record.id)
      if (state.revokedRemovals)
        state.revokedRemovals = state.revokedRemovals.filter((entry) => entry.id !== record.id)
      writeState(state)
    } catch (error) {
      rmSync(target, { recursive: true, force: true })
      if (replacing) renameSync(backup, target)
      throw error
    }
    // The new version is installed: an old folder that can't go yet doesn't undo that.
    if (replacing) removeLeftover(backup)
    for (const key of verifiedStamp.keys())
      if (key.startsWith(`${record.id}/`)) verifiedStamp.delete(key)
    if (previous && previous.version !== record.version)
      removeLeftover(packageDir(record.id, previous.version))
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
    input: Readonly<{ url: string; signal?: AbortSignal; onProgress?: (bytes: number) => void }>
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
          stalledMs: options.stalledMs,
          signal: input.signal,
          onProgress: input.onProgress,
        })
      } catch (error) {
        throw refusalFor(isTooLarge(error) ? 'too_large' : 'download_failed', error)
      }
      const unpacked = join(work, 'package')
      try {
        await unpackTarGz(archive, unpacked, {
          maxBytes: MAX_LOOSE_UNPACKED_BYTES,
          maxFiles: Math.min(options.maxFiles ?? MAX_LOOSE_FILES, MAX_LOOSE_FILES),
        })
      } catch (error) {
        throw refusalFor(isTooLarge(error) ? 'too_large' : 'archive_invalid', error)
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
      manifestRaw = JSON.parse(readManifestBytes(path).toString('utf8'))
    } catch {
      throw new InstallError('folder_invalid', 'no adea-app.json')
    }
    const icons =
      typeof manifestRaw === 'object' && manifestRaw !== null
        ? [
            (manifestRaw as { icon?: unknown }).icon,
            (manifestRaw as { railIcon?: unknown }).railIcon,
          ].filter((value): value is string => typeof value === 'string')
        : []
    const work = join(tmpRoot, `folder-${randomBytes(6).toString('hex')}`)
    try {
      const sources = folderFiles(path, icons)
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
      throw refusalFor('folder_invalid', error)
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
      /** Cancels the install until its files are put in place. */
      signal?: AbortSignal
      beforeCommit?: () => void | Promise<void>
    }>
  ): Promise<InstalledApp> {
    const { entry } = input
    if (busy.has(entry.id)) throw new InstallError('busy')
    packageDir(entry.id, entry.version)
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
          stalledMs: options.stalledMs,
          signal: input.signal,
          onProgress: (bytes) => input.onProgress?.(bytes, entry.bytes),
        })
      } catch (error) {
        // Past the size its catalog gives, it isn't that archive.
        throw refusalFor(isTooLarge(error) ? 'archive_mismatch' : 'download_failed', error)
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
        throw refusalFor('archive_invalid', error)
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
        manifest.minAdea !== entry.minAdea ||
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

      if (input.signal?.aborted) throw new InstallError('cancelled')
      await input.beforeCommit?.()
      commit(unpacked, record)
      return record
    } finally {
      rmSync(work, { recursive: true, force: true })
      busy.delete(entry.id)
    }
  }

  /** Return an owned descriptor only after checking the exact file the installer recorded. */
  function openVerified(app: InstalledApp, path: string): { fd: number; stat: Stats } | undefined {
    if (!isPackagePath(path) || !Object.hasOwn(app.files, path) || !isSemver(app.version)) return
    const expected = app.files[path]!
    let opened: { fd: number; stat: Stats } | undefined
    try {
      opened = openRegularFile(packagesRoot, [app.id, app.version, ...path.split('/')])
      const { fd, stat } = opened
      if (stat.size !== expected.bytes) return
      const key = `${app.id}/${path}`
      const stamp = `${app.version}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
      if (verifiedStamp.get(key) !== stamp) {
        if (hashFile(fd, hashBuffer) !== expected.sha256) return
        verifiedStamp.set(key, stamp)
      }
      const result = opened
      opened = undefined
      return result
    } catch {
      return undefined
    } finally {
      if (opened) closeSync(opened.fd)
    }
  }

  function verifyPackage(app: InstalledApp): Readonly<{ ok: true } | { ok: false; path: string }> {
    for (const path of Object.keys(app.files)) {
      const opened = openVerified(app, path)
      if (!opened) return { ok: false, path }
      closeSync(opened.fd)
    }
    return { ok: true }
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
      return isAppId(id) ? readState().apps[id] : undefined
    },
    /**
     * Whether the list of installed apps couldn't be read and apps it named are still to be
     * installed again. True once per lost list: the owner is told once.
     */
    takeLostList(): boolean {
      if (!existsSync(`${stateFile}.damaged`)) return false
      const state = readState()
      if (state.lostListTold) return false
      const lost =
        existsSync(packagesRoot) &&
        safeList(packagesRoot).some((id) => isAppId(id) && !(id in state.apps) && !(id in unusable))
      state.lostListTold = true
      writeState(state)
      return lost
    },
    packageDir,
    dataDir(id: string): string {
      if (!isAppId(id)) throw new Error('invalid app id')
      return join(dataRoot, id)
    },
    catalogCheckpoint(source: string) {
      const state = readState()
      const sequence = Object.hasOwn(state.sequences, source) ? state.sequences[source] : undefined
      const proof =
        state.catalogProofs && Object.hasOwn(state.catalogProofs, source)
          ? state.catalogProofs[source]
          : undefined
      return { sequence, digest: proof?.digest, revoked: proof?.revoked ?? [] }
    },
    recordCatalog(
      source: string,
      sequence: number,
      digest: string,
      revoked: readonly CatalogRevocation[]
    ): void {
      const state = readState()
      if (Object.hasOwn(state.catalogProofs ?? {}, source) && state.sequences[source] === sequence)
        return
      state.sequences = { ...state.sequences, [source]: sequence }
      state.catalogProofs = { ...state.catalogProofs, [source]: { digest, revoked } }
      writeState(state)
    },
    lastCatalogCheck(source: string, config: string): number | undefined {
      const check = readState().catalogChecks?.[source]
      return check?.config === config ? check.checkedAt : undefined
    },
    recordCatalogCheck(source: string, config: string, checkedAt: number): void {
      const state = readState()
      state.catalogChecks = { ...state.catalogChecks, [source]: { checkedAt, config } }
      writeState(state)
    },
    revokedRemovals(): NonNullable<Readonly<StateFile>['revokedRemovals']> {
      return readState().revokedRemovals ?? []
    },
    markRemovalsSeen(): void {
      const state = readState()
      if (!state.revokedRemovals?.some((entry) => !entry.seen)) return
      state.revokedRemovals = state.revokedRemovals.map((entry) => ({ ...entry, seen: true }))
      writeState(state)
    },
    removedDefaults(): readonly string[] {
      return readState().removedDefaults
    },
    /** Narrows or widens grants within what the manifest asks for. */
    setGrants(id: string, grants: readonly AppPermissionGrant[]): InstalledApp {
      const state = readState()
      const app = isAppId(id) ? state.apps[id] : undefined
      if (!app) throw new Error('not_installed')
      if (!grants.every((grant) => app.manifest.permissions.includes(grant)))
        throw new InstallError('grants_invalid')
      const next = { ...app, grants: Object.freeze([...grants]) }
      state.apps[id] = next
      writeState(state)
      return next
    },
    /** Checks the installed files before loading a module or running a sidecar. */
    verify(id: string, known?: InstalledApp): Readonly<{ ok: true } | { ok: false; path: string }> {
      const app = isAppId(id) ? (known?.id === id ? known : readState().apps[id]) : undefined
      return app ? verifyPackage(app) : { ok: false, path: '' }
    },
    /** Streams the exact regular file that passed verification. */
    asset(
      app: InstalledApp,
      path: string
    ): Readonly<{ body: ReadableStream<Uint8Array>; bytes: number }> | undefined {
      const opened = openVerified(app, path)
      if (!opened) return
      return {
        // The Node and DOM stream declarations use different reader overloads.
        body: Readable.toWeb(
          createReadStream('', { fd: opened.fd })
        ) as unknown as ReadableStream<Uint8Array>,
        bytes: opened.stat.size,
      }
    },
    /**
     * The app's package files as installed, each checked against its recorded hash, for an export.
     * Undefined when any file fails the check.
     */
    packageFiles(
      app: InstalledApp
    ): readonly Readonly<{ path: string; data: Buffer; executable: boolean }>[] | undefined {
      const out: { path: string; data: Buffer; executable: boolean }[] = []
      for (const path of Object.keys(app.files).toSorted()) {
        const opened = openVerified(app, path)
        if (!opened) return undefined
        try {
          out.push({
            path,
            data: readFileSync(opened.fd),
            executable: (opened.stat.mode & 0o111) !== 0,
          })
        } finally {
          closeSync(opened.fd)
        }
      }
      return out
    },
    /** Removes the app's package and record; its data folder goes too unless kept. */
    uninstall(
      id: string,
      options_: Readonly<{
        keepData: boolean
        wasDefault?: boolean
        revoke?: boolean
        revocation?: { name?: string; reason: string; removedByAdea?: true }
      }>
    ): void {
      if (!isAppId(id)) return
      if (!options_.revoke && busy.has(id)) throw new InstallError('busy')
      const state = readState()
      if (!state.apps[id]) return
      // The data moves aside before the record goes, so data that can't be deleted now leaves the
      // app installed instead of an uninstall that kept what the owner wanted gone.
      const data = join(dataRoot, id)
      const discarded = join(tmpRoot, `removed-${randomBytes(6).toString('hex')}`)
      const discarding =
        !options_.keepData &&
        existsSync(dataRoot) &&
        lstatSync(dataRoot).isDirectory() &&
        existsSync(data)
      if (discarding) {
        makeDirectory(tmpRoot, 0o700)
        renameSync(data, discarded)
      }
      delete state.apps[id]
      if (options_.revocation !== undefined) {
        state.revokedRemovals = [
          ...(state.revokedRemovals ?? []).filter((entry) => entry.id !== id),
          { id, ...options_.revocation },
        ]
      }
      if (options_.wasDefault && !state.removedDefaults.includes(id)) state.removedDefaults.push(id)
      try {
        writeState(state)
      } catch (error) {
        if (discarding) {
          // A sidecar that saved as it stopped made the folder again; the app's data goes back.
          rmSync(data, { recursive: true, force: true })
          renameSync(discarded, data)
        }
        throw error
      }
      if (discarding) removeLeftover(discarded)
      if (existsSync(packagesRoot) && lstatSync(packagesRoot).isDirectory())
        removeLeftover(join(packagesRoot, id))
      for (const key of verifiedStamp.keys())
        if (key.startsWith(`${id}/`)) verifiedStamp.delete(key)
    },
  })
}

/** A record this module wrote; a hand-edited or damaged one is not an installed app. */
function isInstalledRecord(id: string, value: unknown): value is InstalledApp {
  if (!isAppId(id) || !isRecord(value) || !isRecord(value.manifest)) return false
  const { manifest } = value
  return (
    value.id === id &&
    isSemver(value.version) &&
    typeof value.source === 'string' &&
    Array.isArray(value.grants) &&
    isRecord(value.files) &&
    Object.values(value.files).every(isRecord) &&
    ['name', 'publisher', 'description', 'kind'].every(
      (key) => typeof manifest[key] === 'string'
    ) &&
    Array.isArray(manifest.permissions) &&
    (manifest.sidecar === undefined || isRecord(manifest.sidecar))
  )
}

/**
 * Deletes a folder nothing points at anymore. One that can't go now (Windows keeps a folder a
 * process still uses) stays until `recover` tries again at the next start.
 */
function removeLeftover(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch {
    // Still in use.
  }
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
    return lstatSync(dir).isDirectory() ? readdirSync(dir) : []
  } catch {
    return []
  }
}
