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
  writeSync,
} from 'node:fs'
import { join } from 'node:path'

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

  const inRoot = (path: string): string => {
    const checked = folderSyncPath(path)
    if (!checked) throw new FolderSyncError('invalid', 'that path is not inside the folder')
    try {
      return resolveInRoot(root, checked)
    } catch (error) {
      if (error instanceof PiSyncPathError)
        throw new FolderSyncError('invalid', 'that path passes through a link or a non-folder')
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
    const h = bare(await hashFileAt(absolute))
    hashes.set(path, { size: stat.size, mtimeMs: stat.mtimeMs, ino: stat.ino, h })
    return h
  }

  const isCheckout = async () => {
    const result = await git(['rev-parse', '--is-inside-work-tree']).catch(() => undefined)
    return result?.exitCode === 0 && result.stdout.trim() === 'true'
  }

  const gitHead = async (): Promise<FolderSyncGitHead | undefined> => {
    if (!(await isCheckout())) return undefined
    const [branch, head, unmerged] = await Promise.all([
      git(['symbolic-ref', '-q', '--short', 'HEAD']),
      git(['rev-parse', '-q', '--verify', 'HEAD^{commit}']),
      git(['ls-files', '-u', '-z']),
    ])
    const flag = unmerged.exitCode === 0 && unmerged.stdout.length > 0 ? { unmerged: true } : {}
    const commit = head.exitCode === 0 ? head.stdout.trim() : undefined
    const name = branch.exitCode === 0 ? branch.stdout.trim() : undefined
    if (name && commit) return { branch: name, head: commit, ...flag } as FolderSyncGitHead
    return { detached: true, ...(commit ? { head: commit } : {}), ...flag } as FolderSyncGitHead
  }

  /** Every candidate path: git's own list in a checkout, else a walk that honours `.gitignore`. */
  const candidates = async (): Promise<string[]> => {
    if (await isCheckout()) {
      const listed = await git(['ls-files', '-z', '--cached', '--others', '--exclude-standard'])
      if (listed.exitCode !== 0)
        throw new FolderSyncError('unavailable', 'git could not list files')
      return [
        ...new Set(listed.stdout.split(GIT_FIELD_SEPARATOR).filter((path) => path.length > 0)),
      ]
    }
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

  const manifest = async (): Promise<FolderManifest> => {
    sweep()
    const paths = await candidates()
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
    const head = await gitHead()
    return { entries, tooLarge, ...(head ? { git: head } : {}) }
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
    const absolute = inRoot(source.path)
    // The first chunk proves the file is still the version the manifest named; the reader checks
    // the whole file's hash again once every chunk arrived.
    if (offset === 0 && (await hashOf(source.path, absolute)) !== source.sha256)
      throw new FolderSyncError('changed', 'the file changed since it was listed')
    try {
      return readAt(absolute, offset)
    } catch (error) {
      if (error instanceof FolderSyncError) throw error
      throw new FolderSyncError('not_found', 'the file is gone')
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
      const handle = openSync(upload.path, 'a')
      try {
        writeSync(handle, chunk.data)
      } finally {
        closeSync(handle)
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
    } finally {
      rmSync(finished.path, { force: true })
      staged.delete(chunk.upload)
    }
    return { done: true }
  }

  const remove: FolderSyncRoot['remove'] = async (path, base) => {
    const absolute = inRoot(path)
    if (!existsSync(absolute)) return
    const current = await hashOf(path, absolute)
    if (current !== base) throw new FolderSyncError('changed', 'the file changed on this machine')
    unlinkSync(absolute)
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

  /**
   * Work in progress that the commits being fast-forwarded to already hold, byte for byte, is
   * set aside first: an untracked file that the commits add is removed and a changed tracked
   * file is reset, since the fast-forward puts the very same bytes back. Anything else stays.
   */
  const settleArrived = async (from: string, to: string) => {
    const status = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'])
    if (status.exitCode !== 0) return
    const fields = status.stdout.split(GIT_FIELD_SEPARATOR)
    for (let index = 0; index < fields.length; index++) {
      const field = fields[index]!
      if (field.length < 4) continue
      const code = field.slice(0, 2)
      const path = field.slice(3)
      // A rename's original path follows it; neither is touched.
      if (code.includes('R') || code.includes('C')) {
        index++
        continue
      }
      if (!folderSyncPath(path)) continue
      const absolute = join(root, ...path.split('/'))
      let stat
      try {
        stat = lstatSync(absolute)
      } catch {
        continue
      }
      if (!stat.isFile()) continue
      const [there, here] = await Promise.all([
        git(['rev-parse', '-q', '--verify', `${to}:${path}`]),
        git(['hash-object', '--', path]),
      ])
      if (there.exitCode !== 0 || here.exitCode !== 0) continue
      if (there.stdout.trim() !== here.stdout.trim()) continue
      if (code === '??') unlinkSync(absolute)
      else if (code[0] === ' ') {
        const before = await git(['cat-file', '-e', `${from}:${path}`])
        if (before.exitCode === 0) {
          // The name is one file, also when it holds wildcard characters.
          await git(['--literal-pathspecs', 'checkout', '-q', from, '--', path])
        }
      }
    }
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
      await settleArrived(from, to)
      const dirty = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all'])
      const stash = dirty.exitCode === 0 && dirty.stdout.length > 0
      if (stash) {
        const pushed = await git(
          ['stash', 'push', '--include-untracked', '-q', '-m', 'ADEA sync: work in progress'],
          STASH_IDENTITY
        )
        if (pushed.exitCode !== 0)
          throw new FolderSyncError('unavailable', 'git could not set the work in progress aside')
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
    close() {
      for (const upload of staged.values()) rmSync(upload.path, { force: true })
      for (const bundle of bundles.values()) rmSync(bundle.path, { force: true })
      staged.clear()
      bundles.clear()
    },
  }
}
