// One synced folder as either end of a pair sees it (adea#317): its manifest, chunked reads and
// writes, deletes and, for a git checkout, commit bundles. The computer that runs a pair uses one
// of these for its own folder; the other machine uses one for the folder it accepted, behind
// `peer.sync.*` (peer-sync-host.ts). Both ends run the same code, so a round is symmetric.
//
// Nothing here overwrites what it has not seen. A write names the content it replaces (`base`, or
// null for a file that must not exist yet) and is refused with `changed` when the folder holds
// something else; a delete does the same. A written file is staged as `.adea-sync-<upload>` in the
// folder and renamed into place only once all its bytes arrived and their SHA-256 matched. Paths
// are relative and checked on every call: none leaves the folder or passes through a link, and
// nothing inside `.git` is ever listed, read or written.
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs'
import { join } from 'node:path'

import { writeFullySync } from '../../durable-file'
import {
  FOLDER_SYNC_MAX_FILE_BYTES,
  FOLDER_SYNC_MAX_FILES,
  FOLDER_SYNC_READ_BYTES,
  FOLDER_SYNC_TEMP_PREFIX,
  folderSyncPath,
  type FolderSyncApplyAnswer,
  type FolderSyncBundleAnswer,
  type FolderSyncEntry,
  type FolderSyncGitHead,
} from '../../../../../../packages/types/src/folder-sync'
import { hashFileAt } from '../../pi-device/sync/folder'
import { PiSyncPathError, resolveInRoot } from '../../pi-device/sync/paths'
import { GIT_FIELD_SEPARATOR, runGit } from '../worktrees/git-run'
import { isIgnored, parseGitignore, type IgnoreRule } from './ignore'

export type FolderSyncErrorCode =
  | 'changed'
  | 'not_found'
  | 'too_large'
  | 'invalid'
  | 'not_git'
  | 'too_many_files'
  /** This person or this disk may not hold that one file. */
  | 'unwritable'
  | 'unavailable'

export class FolderSyncError extends Error {
  constructor(
    readonly code: FolderSyncErrorCode,
    message: string = code
  ) {
    super(message)
    this.name = 'FolderSyncError'
  }
}

export type FolderManifest = Readonly<{
  entries: readonly FolderSyncEntry[]
  git?: FolderSyncGitHead
  tooLarge: readonly string[]
}>

export type ReadSource = Readonly<{ path: string; sha256: string }> | Readonly<{ bundle: string }>
export type WriteTarget =
  | Readonly<{ path: string; base: string | null; x?: boolean }>
  | Readonly<{ bundle: true }>

export type FolderSyncRoot = Readonly<{
  root: string
  manifest(): Promise<FolderManifest>
  read(source: ReadSource, offset: number): Promise<Readonly<{ data: Uint8Array; size: number }>>
  write(
    input: Readonly<{
      upload: string
      offset: number
      data: Uint8Array
      size: number
      sha256: string
      target: WriteTarget
    }>
  ): Promise<Readonly<{ done: boolean }>>
  remove(path: string, base: string): Promise<void>
  bundleSince(branch: string, base: string): Promise<FolderSyncBundleAnswer>
  apply(upload: string, branch: string, from: string, to: string): Promise<FolderSyncApplyAnswer>
  /** The file as a commit of this checkout writes it to disk; undefined when it has none. */
  committed(commit: string, path: string): Promise<Uint8Array | undefined>
  /** Drops staged uploads and bundles. */
  close(): void
}>

/** How long an upload or bundle nobody finished stays. */
const STAGED_TTL_MS = 10 * 60_000
/** Names never worth moving between machines, whatever the ignore files say. */
const NOISE = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])
const EXECUTABLE = process.platform === 'win32' ? 0 : 0o111
/** A git child's identity for the one commit it may make: a stash of the work in progress. */
const STASH_IDENTITY = {
  GIT_AUTHOR_NAME: 'ADEA sync',
  GIT_AUTHOR_EMAIL: 'sync@adea.invalid',
  GIT_COMMITTER_NAME: 'ADEA sync',
  GIT_COMMITTER_EMAIL: 'sync@adea.invalid',
}

/** What a refused write or delete of one path means: nothing for the others, unless the disk fails. */
const pathError = (error: unknown): unknown =>
  error instanceof FolderSyncError ||
  ['ENOSPC', 'EDQUOT', 'EIO', 'EMFILE', 'ENFILE'].includes(
    (error as NodeJS.ErrnoException | undefined)?.code ?? 'EIO'
  )
    ? error
    : new FolderSyncError('unwritable', 'the file cannot be written on this machine')

/** Paths as one git child takes them: Windows allows 32,767 characters for a whole command line. */
const ARGUMENTS_MAX = 200
const ARGUMENTS_MAX_CHARS = 16_000
function argumentChunks(paths: readonly string[]): string[][] {
  const chunks: string[][] = []
  let chars = 0
  for (const path of paths) {
    const last = chunks.at(-1)
    if (last && last.length < ARGUMENTS_MAX && chars + path.length < ARGUMENTS_MAX_CHARS) {
      last.push(path)
      chars += path.length
    } else {
      chunks.push([path])
      chars = path.length
    }
  }
  return chunks
}

/** What tells one version of a plain file from the next; undefined for anything else. */
function fileVersion(absolute: string): string | undefined {
  const stat = lstatSync(absolute, { bigint: true, throwIfNoEntry: false })
  return stat?.isFile() ? `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}` : undefined
}

const bare = (hash: string) => hash.replace(/^sha256:/, '')

type Staged = {
  path: string
  written: number
  size: number
  sha256: string
  hash: ReturnType<typeof createHash>
  target: WriteTarget
  at: number
  done: boolean
}

type Cached = Readonly<{ size: number; mtimeMs: number; ino: number; h: string }>

export function createFolderSyncRoot(input: {
  /** The folder, as a real (canonical) path. */
  root: string
  /** Where bundles are staged: outside the folder, owned by this app. */
  stagingDir: string
  now?: () => number
}): FolderSyncRoot {
  const root = input.root
  const now = input.now ?? Date.now
  const staged = new Map<string, Staged>()
  const bundles = new Map<string, { path: string; at: number; size: number }>()
  const hashes = new Map<string, Cached>()

  const git = (args: readonly string[], env?: Record<string, string>) =>
    runGit(args, { cwd: root, timeoutMs: 120_000, ...(env ? { env } : {}) })

  const sweep = () => {
    const cutoff = now() - STAGED_TTL_MS
    for (const [id, upload] of staged)
      if (upload.at < cutoff) {
        rmSync(upload.path, { force: true })
        staged.delete(id)
      }
    for (const [id, bundle] of bundles)
      if (bundle.at < cutoff) {
        rmSync(bundle.path, { force: true })
        bundles.delete(id)
      }
  }

  const inRoot = (path: string, replaced: FolderSyncErrorCode = 'invalid'): string => {
    const checked = folderSyncPath(path)
    if (!checked) throw new FolderSyncError('invalid', 'that path is not inside the folder')
    try {
      return resolveInRoot(root, checked)
    } catch (error) {
      if (error instanceof PiSyncPathError)
        throw new FolderSyncError(
          error.code === 'SYNC_PATH_NOT_FILE' ? replaced : 'invalid',
          'that path passes through a link or a non-folder'
        )
      throw error
    }
  }

  /** The file's hash, from the cache while its size, time and inode are unchanged. */
  const hashOf = async (path: string, absolute: string): Promise<string | undefined> => {
    let stat
    try {
      stat = lstatSync(absolute)
    } catch {
      hashes.delete(path)
      return undefined
    }
    if (!stat.isFile()) return undefined
    const cached = hashes.get(path)
    if (
      cached &&
      cached.size === stat.size &&
      cached.mtimeMs === stat.mtimeMs &&
      cached.ino === stat.ino
    )
      return cached.h
    let h: string
    try {
      h = bare(await hashFileAt(absolute))
    } catch {
      // Gone since, or not this person's to read: one file never stops the others from syncing.
      hashes.delete(path)
      return undefined
    }
    hashes.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, h })
    return h
  }

  const committed: FolderSyncRoot['committed'] = async (commit, path) => {
    const shown = await runGit(['cat-file', '--filters', `${commit}:./${path}`], {
      cwd: root,
      stdout: 'bytes',
    }).catch(() => undefined)
    return shown?.exitCode === 0 ? Buffer.from(shown.stdout, 'latin1') : undefined
  }

  const isCheckout = async () => {
    const result = await git(['rev-parse', '--is-inside-work-tree']).catch(() => undefined)
    return result?.exitCode === 0 && result.stdout.trim() === 'true'
  }

  const gitHead = async (): Promise<FolderSyncGitHead | undefined> => {
    // One git child answers both: `true`, then the commit (absent before the first one).
    const checkout = await git([
      'rev-parse',
      '--is-inside-work-tree',
      '-q',
      '--verify',
      'HEAD^{commit}',
    ]).catch(() => undefined)
    const [inside, commit] = checkout?.stdout.trim().split('\n') ?? []
    if (inside !== 'true') return undefined
    const [branch, unmerged] = await Promise.all([
      git(['symbolic-ref', '-q', '--short', 'HEAD']),
      git(['ls-files', '-u', '-z']),
    ])
    const flag = unmerged.exitCode === 0 && unmerged.stdout.length > 0 ? { unmerged: true } : {}
    const name = branch.exitCode === 0 ? branch.stdout.trim() : undefined
    if (name && commit) return { branch: name, head: commit, ...flag } as FolderSyncGitHead
    return { detached: true, ...(commit ? { head: commit } : {}), ...flag } as FolderSyncGitHead
  }

  /**
   * Git's own list of a checkout's files; undefined for a folder that is no checkout. Git refuses
   * `--others` outside a work tree, so only a refusal has to ask which of the two it is.
   */
  const gitPaths = async (): Promise<string[] | undefined> => {
    let failure: unknown = new FolderSyncError('unavailable', 'git could not list files')
    const listed = await git([
      'ls-files',
      '-z',
      '--cached',
      '--others',
      '--exclude-standard',
    ]).catch((error: unknown) => {
      failure = error
      return undefined
    })
    if (listed?.exitCode === 0)
      return [
        ...new Set(listed.stdout.split(GIT_FIELD_SEPARATOR).filter((path) => path.length > 0)),
      ]
    if (await isCheckout()) throw failure
    return undefined
  }

  /** Every file of a folder that is no checkout, by a walk that honours `.gitignore`. */
  const walkedPaths = (): string[] => {
    const found: string[] = []
    const walk = (relative: string, rules: readonly IgnoreRule[]) => {
      const directory = relative === '' ? root : join(root, ...relative.split('/'))
      let own = rules
      const ignoreFile = join(directory, '.gitignore')
      if (existsSync(ignoreFile)) {
        try {
          own = [...rules, ...parseGitignore(readFileSync(ignoreFile, 'utf8'), relative)]
        } catch {
          own = rules
        }
      }
      let names: string[]
      try {
        names = readdirSync(directory).toSorted()
      } catch {
        // A folder that is gone (moved, on a disk that is not mounted) is not an empty one.
        if (relative === '')
          throw new FolderSyncError('unavailable', 'the folder cannot be read right now')
        return
      }
      for (const name of names) {
        if (name === '.git') continue
        const path = relative === '' ? name : `${relative}/${name}`
        let stat
        try {
          stat = lstatSync(join(directory, name))
        } catch {
          continue
        }
        if (stat.isSymbolicLink()) continue
        if (stat.isDirectory()) {
          if (!isIgnored(own, path, true)) walk(path, own)
        } else if (stat.isFile() && !isIgnored(own, path, false)) {
          found.push(path)
          if (found.length > FOLDER_SYNC_MAX_FILES)
            throw new FolderSyncError('too_many_files', 'the folder has too many files to sync')
        }
      }
    }
    walk('', [])
    return found
  }

  const listFiles = async (
    paths: readonly string[]
  ): Promise<Pick<FolderManifest, 'entries' | 'tooLarge'>> => {
    if (paths.length > FOLDER_SYNC_MAX_FILES)
      throw new FolderSyncError('too_many_files', 'the folder has too many files to sync')
    const entries: FolderSyncEntry[] = []
    const tooLarge: string[] = []
    const live = new Set<string>()
    for (const path of paths) {
      if (!folderSyncPath(path) || NOISE.has(path.slice(path.lastIndexOf('/') + 1))) continue
      let absolute: string
      try {
        absolute = resolveInRoot(root, path)
      } catch {
        continue
      }
      let stat
      try {
        stat = lstatSync(absolute)
      } catch {
        continue
      }
      // Links, submodules and anything else that is not a plain file stay where they are.
      if (!stat.isFile()) continue
      if (stat.size > FOLDER_SYNC_MAX_FILE_BYTES) {
        tooLarge.push(path)
        continue
      }
      const h = await hashOf(path, absolute)
      if (!h) continue
      live.add(path)
      entries.push({
        p: path,
        s: stat.size,
        h,
        ...((stat.mode & EXECUTABLE) !== 0 ? { x: 1 as const } : {}),
      })
    }
    for (const path of hashes.keys()) if (!live.has(path)) hashes.delete(path)
    entries.sort((left, right) => (left.p < right.p ? -1 : left.p > right.p ? 1 : 0))
    return { entries, tooLarge }
  }

  const manifest = async (): Promise<FolderManifest> => {
    sweep()
    const paths = await gitPaths()
    if (paths) {
      const files = await listFiles(paths)
      // Read after the files, so a merge that began meanwhile shows as unmerged.
      const head = await gitHead()
      return { ...files, ...(head ? { git: head } : {}) }
    }
    return listFiles(walkedPaths())
  }

  const readAt = (absolute: string, offset: number) => {
    const size = statSync(absolute).size
    if (offset > size) throw new FolderSyncError('invalid', 'that offset is past the end')
    const length = Math.min(FOLDER_SYNC_READ_BYTES, size - offset)
    const buffer = Buffer.allocUnsafe(length)
    const handle = openSync(absolute, 'r')
    try {
      let read = 0
      while (read < length) {
        const got = readSync(handle, buffer, read, length - read, offset + read)
        if (got === 0) break
        read += got
      }
      return { data: new Uint8Array(buffer.subarray(0, read)), size }
    } finally {
      closeSync(handle)
    }
  }

  const read: FolderSyncRoot['read'] = async (source, offset) => {
    if ('bundle' in source) {
      const bundle = bundles.get(source.bundle)
      if (!bundle) throw new FolderSyncError('not_found', 'that bundle is gone')
      bundle.at = now()
      return readAt(bundle.path, offset)
    }
    // A folder took the file's place, or a file one of its folders': the file is gone.
    const absolute = inRoot(source.path, 'not_found')
    // The first chunk proves the file is still the version the manifest named; the reader checks
    // the whole file's hash again once every chunk arrived.
    if (offset === 0 && (await hashOf(source.path, absolute)) !== source.sha256)
      throw new FolderSyncError('changed', 'the file changed since it was listed')
    try {
      return readAt(absolute, offset)
    } catch (error) {
      if (error instanceof FolderSyncError) throw error
      const code = (error as NodeJS.ErrnoException).code
      // Only a file missing from a folder that is here is gone: one that cannot be read right now,
      // or whose whole project folder is away, is still there.
      if ((code === 'ENOENT' || code === 'ENOTDIR') && existsSync(root))
        throw new FolderSyncError('not_found', 'the file is gone')
      throw new FolderSyncError('unavailable', 'the file cannot be read')
    }
  }

  /** Puts a finished upload in place, if the folder still holds what the writer expected. */
  const place = async (upload: Staged, target: Extract<WriteTarget, { path: string }>) => {
    const absolute = inRoot(target.path)
    const current = existsSync(absolute) ? await hashOf(target.path, absolute) : undefined
    if (existsSync(absolute) && current === undefined)
      throw new FolderSyncError('invalid', 'something other than a file is in the way')
    if ((current ?? null) !== target.base)
      throw new FolderSyncError('changed', 'the file changed on this machine')
    const slash = target.path.lastIndexOf('/')
    if (slash !== -1) {
      // Each folder on the way is made, and checked again: none may be a link.
      const parent = target.path.slice(0, slash).split('/')
      let made = root
      for (const segment of parent) {
        made = join(made, segment)
        if (!existsSync(made)) mkdirSync(made)
        const stat = lstatSync(made)
        if (stat.isSymbolicLink() || !stat.isDirectory())
          throw new FolderSyncError('invalid', 'that path passes through a link or a non-folder')
      }
    }
    if (EXECUTABLE !== 0) {
      // A replaced file keeps its permissions; only its executable bits follow the source's.
      const kept = current !== undefined ? statSync(absolute).mode & 0o777 : 0o644
      const readable = ((kept & 0o444) >> 2) as number
      chmodSync(upload.path, target.x ? kept | readable : kept & ~0o111)
    }
    renameSync(upload.path, absolute)
    hashes.delete(target.path)
  }

  const write: FolderSyncRoot['write'] = async (chunk) => {
    sweep()
    if (chunk.size > FOLDER_SYNC_MAX_FILE_BYTES)
      throw new FolderSyncError('too_large', 'that file is too large to sync')
    let upload = staged.get(chunk.upload)
    if (chunk.offset === 0 && !upload) {
      const bundle = 'bundle' in chunk.target
      if (!bundle) inRoot(chunk.target.path)
      if (bundle) mkdirSync(input.stagingDir, { recursive: true, mode: 0o700 })
      const path = bundle
        ? join(input.stagingDir, `${chunk.upload}.bundle`)
        : join(root, `${FOLDER_SYNC_TEMP_PREFIX}${chunk.upload}`)
      closeSync(openSync(path, 'wx', 0o600))
      upload = {
        path,
        written: 0,
        size: chunk.size,
        sha256: chunk.sha256,
        hash: createHash('sha256'),
        target: chunk.target,
        at: now(),
        done: false,
      }
      staged.set(chunk.upload, upload)
    }
    if (
      !upload ||
      upload.done ||
      upload.written !== chunk.offset ||
      upload.size !== chunk.size ||
      upload.sha256 !== chunk.sha256 ||
      JSON.stringify(upload.target) !== JSON.stringify(chunk.target) ||
      chunk.offset + chunk.data.byteLength > chunk.size
    ) {
      if (upload) {
        rmSync(upload.path, { force: true })
        staged.delete(chunk.upload)
      }
      throw new FolderSyncError('invalid', 'that chunk does not follow the upload')
    }
    if (chunk.data.byteLength > 0) {
      try {
        const handle = openSync(upload.path, 'a')
        try {
          writeFullySync(handle, chunk.data)
        } finally {
          closeSync(handle)
        }
      } catch (error) {
        // A disk with no room left: what arrived so far gives its room back.
        rmSync(upload.path, { force: true })
        staged.delete(chunk.upload)
        throw error
      }
      upload.hash.update(chunk.data)
      upload.written += chunk.data.byteLength
    }
    upload.at = now()
    if (upload.written < upload.size) return { done: false }
    const finished = upload
    if (finished.hash.digest('hex') !== finished.sha256) {
      rmSync(finished.path, { force: true })
      staged.delete(chunk.upload)
      throw new FolderSyncError('invalid', 'the file arrived damaged')
    }
    finished.done = true
    if ('bundle' in finished.target) return { done: true }
    try {
      await place(finished, finished.target)
    } catch (error) {
      throw pathError(error)
    } finally {
      rmSync(finished.path, { force: true })
      staged.delete(chunk.upload)
    }
    return { done: true }
  }

  const remove: FolderSyncRoot['remove'] = async (path, base) => {
    const absolute = inRoot(path)
    try {
      lstatSync(absolute)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') return
      // In a folder that cannot be read the file is not gone, only out of sight.
      throw new FolderSyncError('changed', 'the file cannot be read right now')
    }
    const current = await hashOf(path, absolute)
    if (current !== base) throw new FolderSyncError('changed', 'the file changed on this machine')
    try {
      unlinkSync(absolute)
    } catch (error) {
      throw pathError(error)
    }
    hashes.delete(path)
    // Folders the delete left empty go too, never the synced folder itself.
    const segments = path.split('/').slice(0, -1)
    while (segments.length > 0) {
      const directory = join(root, ...segments)
      try {
        if (readdirSync(directory).length > 0) break
        rmdirSync(directory)
      } catch {
        break
      }
      segments.pop()
    }
  }

  const bundleSince: FolderSyncRoot['bundleSince'] = async (branch, base) => {
    sweep()
    const head = await gitHead()
    if (!head) throw new FolderSyncError('not_git', 'the folder is not a git checkout')
    if (!('branch' in head) || head.branch !== branch)
      return { result: 'other_branch', ...(head.head ? { head: head.head } : {}) }
    if (head.head === base) return { result: 'same', head: head.head }
    const ancestor = await git(['merge-base', '--is-ancestor', base, head.head])
    if (ancestor.exitCode !== 0) return { result: 'diverged', head: head.head }
    mkdirSync(input.stagingDir, { recursive: true, mode: 0o700 })
    const id = randomUUID()
    const path = join(input.stagingDir, `${id}.bundle`)
    const created = await git(['bundle', 'create', '-q', path, `refs/heads/${branch}`, `^${base}`])
    if (created.exitCode !== 0) {
      rmSync(path, { force: true })
      throw new FolderSyncError('unavailable', 'git could not bundle the commits')
    }
    const size = statSync(path).size
    bundles.set(id, { path, at: now(), size })
    return {
      result: 'bundle',
      head: head.head,
      bundle: id,
      size,
      sha256: bare(await hashFileAt(path)),
    }
  }

  /** The object each path, from the folder, names in `commit`; paths it lacks are left out. */
  const objectsIn = async (commit: string, paths: readonly string[]) => {
    const objects = new Map<string, string>()
    for (const some of argumentChunks(paths)) {
      const listed = await git(['--literal-pathspecs', 'ls-tree', '-z', commit, '--', ...some])
      if (listed.exitCode !== 0) continue
      // `<mode> <type> <object>\t<path>`
      for (const line of listed.stdout.split(GIT_FIELD_SEPARATOR)) {
        const tab = line.indexOf('\t')
        if (tab !== -1) objects.set(line.slice(tab + 1), line.slice(0, tab).split(' ')[2]!)
      }
    }
    return objects
  }

  /** The object git would store for each file as it stands; one git cannot read is left out. */
  const objectsHere = async (paths: readonly string[]) => {
    const objects = new Map<string, string>()
    const hash = async (some: readonly string[]): Promise<void> => {
      const hashed = await git(['hash-object', '--', ...some])
      if (hashed.exitCode === 0) {
        const ids = hashed.stdout.trim().split('\n')
        for (const [index, path] of some.entries()) objects.set(path, ids[index]!)
      } else if (some.length > 1) for (const path of some) await hash([path])
    }
    for (const some of argumentChunks(paths)) await hash(some)
    return objects
  }

  /**
   * Work in progress that the commits being fast-forwarded to already hold, byte for byte, is
   * set aside first: an untracked file that the commits add is removed and a changed tracked
   * file is reset, since the fast-forward puts the very same bytes back. Anything else stays.
   * Files are asked about together, so many changed files take no more git children than one.
   * Answers whether work in progress is left.
   */
  const settleArrived = async (from: string, to: string): Promise<boolean> => {
    const workInProgress = async () => {
      const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'])
      return status.exitCode === 0 ? status.stdout : ''
    }
    const status = await workInProgress()
    if (status === '') return false
    // Status names files from the top of the checkout, which may be above the folder.
    const above = await git(['rev-parse', '--show-prefix'])
    if (above.exitCode !== 0) return true
    const prefix = above.stdout.replace(/\n$/, '')
    const fields = status.split(GIT_FIELD_SEPARATOR)
    const changed = new Map<string, Readonly<{ code: string; absolute: string; seen: string }>>()
    for (let index = 0; index < fields.length; index++) {
      const field = fields[index]!
      if (field.length < 4) continue
      const code = field.slice(0, 2)
      const path = field.slice(3 + prefix.length)
      // A rename's original path follows it; neither is touched.
      if (code.includes('R') || code.includes('C')) {
        index++
        continue
      }
      if (!field.startsWith(prefix, 3)) continue
      if ((code !== '??' && code[0] !== ' ') || !folderSyncPath(path)) continue
      const absolute = join(root, ...path.split('/'))
      const seen = fileVersion(absolute)
      if (seen) changed.set(path, { code, absolute, seen })
    }
    const there = await objectsIn(to, [...changed.keys()])
    const here = await objectsHere([...there.keys()].filter((path) => changed.has(path)))
    const arrived = [...here].filter(([path, object]) => there.get(path) === object)
    const tracked = arrived.map(([path]) => path).filter((path) => changed.get(path)!.code !== '??')
    const before = await objectsIn(from, tracked)
    // A file edited since it was hashed is work in progress again, and stays.
    const unchanged = (path: string) => {
      const { absolute, seen } = changed.get(path)!
      return fileVersion(absolute) === seen
    }
    let settled = false
    for (const [path] of arrived) {
      const { code, absolute } = changed.get(path)!
      if (code !== '??' || !unchanged(path)) continue
      unlinkSync(absolute)
      settled = true
    }
    for (const some of argumentChunks(tracked.filter((path) => before.has(path)))) {
      const reset = some.filter(unchanged)
      if (reset.length === 0) continue
      // Literal: a file named `[id].tsx` names itself, never the files its brackets would match.
      await git(['--literal-pathspecs', 'checkout', '-q', from, '--', ...reset])
      settled = true
    }
    return settled ? (await workInProgress()) !== '' : true
  }

  const apply: FolderSyncRoot['apply'] = async (uploadId, branch, from, to) => {
    const upload = staged.get(uploadId)
    if (!upload || !upload.done || !('bundle' in upload.target))
      throw new FolderSyncError('not_found', 'that bundle never arrived')
    staged.delete(uploadId)
    try {
      const head = await gitHead()
      if (!head) throw new FolderSyncError('not_git', 'the folder is not a git checkout')
      if (!('branch' in head) || head.branch !== branch) return { result: 'other_branch' }
      if (head.unmerged) return { result: 'unmerged', head: head.head }
      if (head.head !== from) return { result: 'changed', head: head.head }
      const verified = await git(['bundle', 'verify', '-q', upload.path])
      if (verified.exitCode !== 0) return { result: 'diverged', head: head.head }
      const fetched = await git(['fetch', '-q', '--no-tags', upload.path, `refs/heads/${branch}`])
      if (fetched.exitCode !== 0)
        throw new FolderSyncError('unavailable', 'git could not read the commits')
      const arrived = await git(['rev-parse', '-q', '--verify', 'FETCH_HEAD^{commit}'])
      if (arrived.exitCode !== 0 || arrived.stdout.trim() !== to)
        throw new FolderSyncError('invalid', 'the commits are not the ones named')
      const ancestor = await git(['merge-base', '--is-ancestor', from, to])
      if (ancestor.exitCode !== 0) return { result: 'diverged', head: head.head }
      const dirty = await settleArrived(from, to)
      const newestStash = async () =>
        (await git(['rev-parse', '-q', '--verify', 'refs/stash'])).stdout.trim()
      let stash = false
      if (dirty) {
        const earlier = await newestStash()
        const pushed = await git(
          ['stash', 'push', '--include-untracked', '-q', '-m', 'ADEA sync: work in progress'],
          STASH_IDENTITY
        )
        if (pushed.exitCode !== 0)
          throw new FolderSyncError('unavailable', 'git could not set the work in progress aside')
        // Git stashes nothing for some changes (a submodule's): the newest stash is then the
        // person's own, and popping it would take it from them.
        stash = (await newestStash()) !== earlier
      }
      const merged = await git(['merge', '--ff-only', '-q', to])
      if (merged.exitCode !== 0) {
        if (stash) await git(['stash', 'pop', '-q'], STASH_IDENTITY)
        return { result: 'changed', head: head.head }
      }
      if (stash) {
        const popped = await git(['stash', 'pop', '-q'], STASH_IDENTITY)
        // A failed pop keeps the stash: nothing is lost, and the person settles it.
        if (popped.exitCode !== 0) return { result: 'kept_stash', head: to }
      }
      return { result: 'applied', head: to }
    } finally {
      rmSync(upload.path, { force: true })
    }
  }

  return {
    root,
    manifest,
    read,
    write,
    remove,
    bundleSince,
    apply,
    committed,
    close() {
      for (const upload of staged.values()) rmSync(upload.path, { force: true })
      for (const bundle of bundles.values()) rmSync(bundle.path, { force: true })
      staged.clear()
      bundles.clear()
    },
  }
}
