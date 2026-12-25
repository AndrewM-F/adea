/*
 * Folder sync between machines (adea#317): one project folder on this computer kept in step with
 * one project folder on a machine it paired directly, in one of two modes.
 *
 * - `git` keeps the branch and the work in progress in step: commits travel as git bundles and the
 *   receiving checkout fast-forwards; uncommitted changes (tracked and untracked files git does not
 *   ignore) travel as files. Ignored files stay where they are.
 * - `files` keeps every file in step that `.gitignore` does not exclude.
 *
 * The computer that set a pair up runs it. Everything it asks of the other machine travels as the
 * paired link's sealed, signed Dev requests (`peer.sync.*` in peer-dev.ts), never through Adea's
 * servers in the clear, and the other machine answers only for a pair it accepted, for that one
 * controller, inside that one folder. Turning a pair Off on either machine ends it there.
 *
 * Nothing is overwritten without proof of what it replaces: every write and delete names the
 * content it expects to find (compare and swap), and a file both machines changed is kept twice,
 * the other machine's version beside it as `name (conflict <machine>).ext`.
 *
 * Pure and small, like `peer-dev`: the desktop shell and the window share one contract.
 */

/** What a pair keeps in step. Off is no pair at all. */
export const FOLDER_SYNC_MODES = ['off', 'git', 'files'] as const
export type FolderSyncMode = (typeof FOLDER_SYNC_MODES)[number]
/** A pair's mode while it exists. */
export type FolderSyncActiveMode = Exclude<FolderSyncMode, 'off'>

/** Where a pair stands. */
export const FOLDER_SYNC_STATES = [
  'waiting',
  'syncing',
  'synced',
  'needs_you',
  'offline',
  'stopped',
  'failed',
] as const
export type FolderSyncState = (typeof FOLDER_SYNC_STATES)[number]

/**
 * Something a round could not settle on its own. Each is listed until the round that clears it:
 * - `both_changed`: both machines changed a file; both copies were kept (`copy` names the other).
 * - `diverged`: both checkouts have commits the other lacks; nothing moved.
 * - `other_branch`: the checkouts are on different branches (or one is detached); nothing moved.
 * - `unmerged`: a checkout has unresolved merge conflicts; nothing moved.
 * - `kept_stash`: a fast-forward could not put the work in progress back cleanly; it is kept in
 *   `git stash` on that machine.
 * - `too_large`: a file over FOLDER_SYNC_MAX_FILE_BYTES stays where it is.
 * - `not_git`: git mode on a folder that is not a git checkout.
 */
export const FOLDER_SYNC_ISSUE_KINDS = [
  'both_changed',
  'diverged',
  'other_branch',
  'unmerged',
  'kept_stash',
  'too_large',
  'not_git',
] as const
export type FolderSyncIssueKind = (typeof FOLDER_SYNC_ISSUE_KINDS)[number]

export type FolderSyncIssue = Readonly<{
  kind: FolderSyncIssueKind
  /** The file, for file issues. */
  path?: string
  /** The kept copy, for `both_changed`. */
  copy?: string
  /** Which machine, for checkout issues: `this` or `peer`. */
  side?: 'this' | 'peer'
  at: string
}>

/** The most issues a pair lists; a round with more lists the first ones. */
export const FOLDER_SYNC_ISSUES_MAX = 50

/**
 * One pair as Settings lists it. `role: 'this'` is a pair this computer runs; `role: 'peer'` is a
 * folder here that another machine keeps in step (it can be turned Off here).
 */
export type FolderSyncPair = Readonly<{
  pairId: string
  role: 'this' | 'peer'
  mode: FolderSyncActiveMode
  /** The project here and its folder. */
  projectId: string
  path: string
  /** The other machine: its direct machine id (`this`) or the grant's peer id (`peer`). */
  machineId: string
  machineName: string
  /** The project on the other machine and its folder there, for pairs this computer runs. */
  remoteProjectId?: string
  remotePath?: string
  state: FolderSyncState
  createdAt: string
  lastSyncedAt?: string
  issues: readonly FolderSyncIssue[]
}>

/** Pairs one computer runs at most. */
export const FOLDER_SYNC_PAIRS_MAX = 64
/** How often a pair syncs on its own. */
export const FOLDER_SYNC_INTERVAL_MS = 20_000
/** Bytes of one file chunk a read answers: sealed, it stays well under PEER_DEV_MAX_ENVELOPE. */
export const FOLDER_SYNC_READ_BYTES = 96 * 1024
/** Bytes of one chunk a write carries: base64 in a body under PEER_DEV_MAX_BODY_BYTES. */
export const FOLDER_SYNC_WRITE_BYTES = 40 * 1024
/** Files one manifest page lists. */
export const FOLDER_SYNC_MANIFEST_PAGE = 400
/** The largest file a pair moves; a larger one stays where it is and is listed as an issue. */
export const FOLDER_SYNC_MAX_FILE_BYTES = 512 * 1024 * 1024
/** Files one folder may hold for a pair; a larger tree fails the round rather than half-syncing. */
export const FOLDER_SYNC_MAX_FILES = 200_000

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const SHA256 = /^[0-9a-f]{64}$/
const COMMIT = /^[0-9a-f]{40}([0-9a-f]{24})?$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/
/** A branch name as git allows it, kept to the plain subset a checkout's name uses. */
const BRANCH = /^(?!\/|.*\/\/|.*\.\.|.*@\{|.*\.lock$|.*\/$)[A-Za-z0-9._\-/+]{1,200}$/

export const isFolderSyncId = (value: unknown): value is string =>
  typeof value === 'string' && UUID.test(value)
export const isSha256 = (value: unknown): value is string =>
  typeof value === 'string' && SHA256.test(value)
export const isGitCommitId = (value: unknown): value is string =>
  typeof value === 'string' && COMMIT.test(value)
export const isGitBranchName = (value: unknown): value is string =>
  typeof value === 'string' && BRANCH.test(value)

/** The code points HFS+ leaves out when it compares names, as git's own path check lists them. */
const HFS_IGNORED = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g

/**
 * Whether a name is `.git` on any filesystem a synced folder may be on, by git's own rules
 * (`core.protectNTFS`, `core.protectHFS`). The same on every system, since both ends share names.
 */
function isGitDirName(name: string): boolean {
  return /^(?:\.git|git~1)[ .]*(?::|$)/i.test(name.replace(HFS_IGNORED, ''))
}

/**
 * A relative POSIX path inside a synced folder, or undefined: no absolute, drive-lettered,
 * backslashed or NUL-carrying path, no empty, `.` or `..` segment in any spelling, nothing inside
 * `.git`, and none of the sync's own temporary files.
 */
export function folderSyncPath(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024) return undefined
  if (value.startsWith('/') || value.includes('\\') || value.includes(String.fromCharCode(0)))
    return undefined
  if (/^[A-Za-z]:(?:\/|$)/.test(value)) return undefined
  const segments = value.split('/')
  if (
    segments.some(
      (part) =>
        part === '' ||
        // Windows drops trailing dots and spaces, so `.. ` can name the folder above there.
        /^\.[ .]*$/.test(part) ||
        isGitDirName(part) ||
        part.startsWith(FOLDER_SYNC_TEMP_PREFIX)
    )
  )
    return undefined
  return value
}

/** The prefix of the temporary files a write stages inside the folder. */
export const FOLDER_SYNC_TEMP_PREFIX = '.adea-sync-'

/** One file in a manifest: path, size, SHA-256 and whether it is executable. */
export type FolderSyncEntry = Readonly<{ p: string; s: number; h: string; x?: 1 }>

/** Where a checkout stands, as a manifest reports it. */
export type FolderSyncGitHead =
  | Readonly<{ branch: string; head: string; unmerged?: true }>
  | Readonly<{ detached: true; head?: string; unmerged?: true }>

/** One manifest page. `next` asks for the following page of the same snapshot. */
export type FolderSyncManifestPage = Readonly<{
  entries: readonly FolderSyncEntry[]
  next?: string
  /** Present on the first page when the folder is a git checkout. */
  git?: FolderSyncGitHead
  /** Present on the first page: files that are too large to move. */
  tooLarge?: readonly string[]
}>

/** What a checkout answers when asked for the commits another one lacks. */
export type FolderSyncBundleAnswer =
  | Readonly<{ result: 'same' | 'diverged' | 'other_branch'; head?: string }>
  | Readonly<{ result: 'bundle'; head: string; bundle: string; size: number; sha256: string }>

/** What a checkout answers when handed commits to fast-forward to. */
export type FolderSyncApplyAnswer = Readonly<{
  result: 'applied' | 'diverged' | 'other_branch' | 'unmerged' | 'kept_stash' | 'changed'
  head?: string
}>

/** The `peer.sync.*` requests, as a machine reads them before it touches anything. */
export type FolderSyncPeerRequest =
  | Readonly<{
      operation: 'peer.sync.open'
      pairId: string
      projectId: string
      mode: FolderSyncActiveMode
    }>
  | Readonly<{ operation: 'peer.sync.close'; pairId: string }>
  | Readonly<{ operation: 'peer.sync.manifest'; pairId: string; cursor?: string }>
  | Readonly<{
      operation: 'peer.sync.read'
      pairId: string
      offset: number
      source: Readonly<{ path: string; sha256: string }> | Readonly<{ bundle: string }>
    }>
  | Readonly<{
      operation: 'peer.sync.write'
      pairId: string
      upload: string
      offset: number
      data: string
      size: number
      sha256: string
      target:
        | Readonly<{ path: string; base: string | null; x?: boolean }>
        | Readonly<{ bundle: true }>
    }>
  | Readonly<{ operation: 'peer.sync.delete'; pairId: string; path: string; base: string }>
  | Readonly<{ operation: 'peer.sync.bundle'; pairId: string; branch: string; base: string }>
  | Readonly<{
      operation: 'peer.sync.apply'
      pairId: string
      upload: string
      branch: string
      from: string
      to: string
    }>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const onlyKeys = (value: Record<string, unknown>, allowed: readonly string[]) =>
  Object.keys(value).every((key) => allowed.includes(key))

const offsetOk = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isSafeInteger(value) &&
  value >= 0 &&
  value <= FOLDER_SYNC_MAX_FILE_BYTES
const cursorOk = (value: unknown) =>
  value === undefined || (typeof value === 'string' && /^[A-Za-z0-9:_-]{1,128}$/.test(value))

/**
 * One `peer.sync.*` request body, strictly, or undefined: unknown keys, malformed ids, paths that
 * leave the folder, chunks over FOLDER_SYNC_WRITE_BYTES and offsets past the size are refused.
 */
export function parseFolderSyncPeerRequest(
  operation: string,
  body: unknown
): FolderSyncPeerRequest | undefined {
  if (!isRecord(body) || !isFolderSyncId(body.pairId)) return undefined
  const pairId = body.pairId
  switch (operation) {
    case 'peer.sync.open': {
      if (!onlyKeys(body, ['pairId', 'projectId', 'mode'])) return undefined
      if (!isFolderSyncId(body.projectId)) return undefined
      if (body.mode !== 'git' && body.mode !== 'files') return undefined
      return { operation, pairId, projectId: body.projectId, mode: body.mode }
    }
    case 'peer.sync.close':
      return onlyKeys(body, ['pairId']) ? { operation, pairId } : undefined
    case 'peer.sync.manifest': {
      if (!onlyKeys(body, ['pairId', 'cursor']) || !cursorOk(body.cursor)) return undefined
      return {
        operation,
        pairId,
        ...(typeof body.cursor === 'string' ? { cursor: body.cursor } : {}),
      }
    }
    case 'peer.sync.read': {
      if (!onlyKeys(body, ['pairId', 'offset', 'source']) || !offsetOk(body.offset))
        return undefined
      const source = body.source
      if (!isRecord(source)) return undefined
      if (onlyKeys(source, ['bundle']) && isFolderSyncId(source.bundle))
        return { operation, pairId, offset: body.offset, source: { bundle: source.bundle } }
      const path = folderSyncPath(source.path)
      if (!onlyKeys(source, ['path', 'sha256']) || !path || !isSha256(source.sha256))
        return undefined
      return { operation, pairId, offset: body.offset, source: { path, sha256: source.sha256 } }
    }
    case 'peer.sync.write': {
      const keys = ['pairId', 'upload', 'offset', 'data', 'size', 'sha256', 'target']
      if (!onlyKeys(body, keys)) return undefined
      if (!isFolderSyncId(body.upload) || !offsetOk(body.offset) || !offsetOk(body.size))
        return undefined
      if (!isSha256(body.sha256) || typeof body.data !== 'string' || !BASE64.test(body.data))
        return undefined
      // base64 of at most FOLDER_SYNC_WRITE_BYTES bytes.
      if (body.data.length > Math.ceil(FOLDER_SYNC_WRITE_BYTES / 3) * 4) return undefined
      if (body.offset > body.size) return undefined
      const target = body.target
      if (!isRecord(target)) return undefined
      const common = {
        operation,
        pairId,
        upload: body.upload,
        offset: body.offset,
        data: body.data,
        size: body.size,
        sha256: body.sha256,
      } as const
      if (onlyKeys(target, ['bundle']) && target.bundle === true)
        return { ...common, target: { bundle: true } }
      const path = folderSyncPath(target.path)
      if (!onlyKeys(target, ['path', 'base', 'x']) || !path) return undefined
      if (target.base !== null && !isSha256(target.base)) return undefined
      if (target.x !== undefined && typeof target.x !== 'boolean') return undefined
      return {
        ...common,
        target: { path, base: target.base, ...(target.x ? { x: true } : {}) },
      }
    }
    case 'peer.sync.delete': {
      const path = folderSyncPath(body.path)
      if (!onlyKeys(body, ['pairId', 'path', 'base']) || !path || !isSha256(body.base))
        return undefined
      return { operation, pairId, path, base: body.base }
    }
    case 'peer.sync.bundle': {
      if (!onlyKeys(body, ['pairId', 'branch', 'base'])) return undefined
      if (!isGitBranchName(body.branch) || !isGitCommitId(body.base)) return undefined
      return { operation, pairId, branch: body.branch, base: body.base }
    }
    case 'peer.sync.apply': {
      if (!onlyKeys(body, ['pairId', 'upload', 'branch', 'from', 'to'])) return undefined
      if (!isFolderSyncId(body.upload) || !isGitBranchName(body.branch)) return undefined
      if (!isGitCommitId(body.from) || !isGitCommitId(body.to)) return undefined
      return {
        operation,
        pairId,
        upload: body.upload,
        branch: body.branch,
        from: body.from,
        to: body.to,
      }
    }
    default:
      return undefined
  }
}

/** One manifest entry as a reader accepts it, or undefined. */
export function parseFolderSyncEntry(value: unknown): FolderSyncEntry | undefined {
  if (!isRecord(value) || !onlyKeys(value, ['p', 's', 'h', 'x'])) return undefined
  const path = folderSyncPath(value.p)
  if (!path || !offsetOk(value.s) || !isSha256(value.h)) return undefined
  if (value.x !== undefined && value.x !== 1) return undefined
  return { p: path, s: value.s, h: value.h, ...(value.x === 1 ? { x: 1 } : {}) }
}

/** A checkout's head as a manifest reports it, or undefined. */
export function parseFolderSyncGitHead(value: unknown): FolderSyncGitHead | undefined {
  if (!isRecord(value)) return undefined
  if (value.unmerged !== undefined && value.unmerged !== true) return undefined
  const unmerged = value.unmerged === true ? { unmerged: true as const } : {}
  if (value.detached === true) {
    if (!onlyKeys(value, ['detached', 'head', 'unmerged'])) return undefined
    if (value.head !== undefined && !isGitCommitId(value.head)) return undefined
    return {
      detached: true,
      ...(typeof value.head === 'string' ? { head: value.head } : {}),
      ...unmerged,
    }
  }
  if (!onlyKeys(value, ['branch', 'head', 'unmerged'])) return undefined
  if (!isGitBranchName(value.branch) || !isGitCommitId(value.head)) return undefined
  return { branch: value.branch, head: value.head, ...unmerged }
}

/**
 * Where a losing version is kept: `name (conflict <machine>).ext` beside the file, the machine
 * named as the person calls it (kept to safe characters), numbered when that name is taken.
 */
export function folderSyncConflictPath(path: string, machine: string, attempt = 1): string {
  const slash = path.lastIndexOf('/')
  const directory = slash === -1 ? '' : path.slice(0, slash + 1)
  const name = path.slice(slash + 1)
  const dot = name.lastIndexOf('.')
  const extension = dot > 0 ? name.slice(dot) : ''
  const stem = extension ? name.slice(0, -extension.length) : name
  const who =
    machine
      .replace(/[^A-Za-z0-9 ._-]+/g, '')
      .trim()
      .slice(0, 32) || 'other machine'
  const suffix = attempt > 1 ? ` ${attempt}` : ''
  return `${directory}${stem} (conflict ${who}${suffix})${extension}`
}
