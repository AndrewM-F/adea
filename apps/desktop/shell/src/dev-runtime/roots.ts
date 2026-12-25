// M10 #34: the authorized-root (RootBookmark) authority.
//
// A RootBookmark is the durable record that an owner authorized one directory
// or repository root on one account/workspace/runtime-node scope. `dev.files.*`
// and `dev.git.*` operations resolve every path through `resolvePath`, which
// revalidates the bookmark and the target identity immediately before the side
// effect: no string-prefix authorization, no ambient absolute paths, symlinked
// spellings rejected, and identity drift marked stale instead of trusted.
import { accessSync, constants, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { basename, join, sep } from 'node:path'
import {
  DevAuthorityError,
  isUuid,
  newRecordId,
  nowIso,
  requireApproval,
  requireLabel,
  sameScope,
  type DevScope,
  type OwnerApproval,
  type OwnerApprovalVerifier,
} from './authority'
import type { AuthorityAudit } from './audit'
import { createDurableJsonStore } from './host-store'

/**
 * Whether `value` is an absolute host path on `platform`: `/…` on macOS and Linux, a drive path
 * (`C:\…` or `C:/…`) or a UNC share (`\\server\share…`) on Windows. A bare `C:` (the current
 * directory on C) and a rooted `\work` (on the current drive) are not absolute.
 */
export function isHostAbsolutePath(
  value: string,
  platform: NodeJS.Platform = process.platform
): boolean {
  if (platform === 'win32') return /^[a-zA-Z]:[\\/]/.test(value) || /^\\\\[^\\/]/.test(value)
  return value.startsWith('/')
}

const isPermissionError = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'EACCES' || code === 'EPERM'
}

/** A folder this computer's own permissions keep ADEA out of, in words instead of an errno. */
const unreadableRoot = (error: unknown): unknown =>
  isPermissionError(error)
    ? new DevAuthorityError('path_denied', 'ADEA does not have permission to read that folder')
    : error

export type FileIdentityValue = Readonly<{
  device?: string
  inode?: string
  birthtimeNs?: string
  mtimeNs: string
  size: string
}>

export type RootBookmarkRecord = Readonly<{
  id: string
  scope: DevScope
  label: string
  kind: 'directory' | 'repository'
  canonicalRoot: string
  rootIdentity: FileIdentityValue
  /**
   * The root directory's creation time, recorded only when the platform reports a real one
   * (see `trustedBirthtimeNs`). Device + inode alone do not prove the folder was not replaced:
   * ext4 hands a freed inode straight back to the next mkdir, so `rm -rf root && mkdir root`
   * keeps both. A recreated folder always has a new creation time. Absent on bookmarks minted
   * before this field existed and on file systems without a creation time; a successful
   * validate fills it in.
   */
  rootBirthtimeNs?: string
  state: 'active' | 'stale' | 'revoked'
  generation: number
  version: number
  createdAt: string
  revokedAt?: string
  revokedReason?: string
}>

export type RootBookmarkPage = Readonly<{
  items: ReadonlyArray<RootBookmarkRecord>
  nextCursor?: string
  observedAt: string
}>

export type PathKind = 'file' | 'directory' | 'special'

const MAX_PAGE_LIMIT = 500
const DEFAULT_PAGE_LIMIT = 100
const AUTHORIZE_ROOT_ACTION = 'authorize a root bookmark'
/** Host-minted authorizations bind a short-lived issuance so a leaked
 *  reference is worthless outside the command that created it. */
const AUTHORIZE_APPROVAL_LIFETIME_MS = 60_000

/** A malformed id and a foreign-scope id read identically: not found. */
function findBookmark(
  records: ReadonlyArray<RootBookmarkRecord>,
  scope: DevScope,
  bookmarkId: string
): RootBookmarkRecord | undefined {
  const record = records.find((entry) => entry.id === bookmarkId)
  if (!record || !isUuid(bookmarkId) || !sameScope(record.scope, scope)) return undefined
  return record
}
const RELATIVE_PATH_MAX = 4096

type RootIdentity = Readonly<{ identity: FileIdentityValue; birthtimeNs?: string }>

function identityOf(absolutePath: string): FileIdentityValue {
  return rootIdentityOf(absolutePath).identity
}

function rootIdentityOf(absolutePath: string): RootIdentity {
  const stats = statSync(absolutePath, { bigint: true })
  const birthtimeNs = trustedBirthtimeNs(stats)
  return {
    identity: {
      device: String(stats.dev),
      inode: String(stats.ino),
      birthtimeNs: String(stats.birthtimeNs),
      mtimeNs: String(stats.mtimeNs),
      size: String(stats.size),
    },
    ...(birthtimeNs === undefined ? {} : { birthtimeNs }),
  }
}

/**
 * The creation time, only when it is provably a real one. macOS (APFS/HFS+), Windows (NTFS
 * creation time) and Linux statx btime (ext4, xfs, btrfs, tmpfs) report one; where a file
 * system has none, Node and Bun report 0, and older stat fallbacks report ctime instead. A
 * stand-in that tracks ctime or mtime would change while the folder lives and refuse a folder
 * that was never replaced, so the value counts only when it is non-zero and strictly earlier
 * than both: a real creation time precedes every later change, and a project folder has had
 * entries added since it was made. A folder still untouched since mkdir is recorded on a later
 * validate, once its entries change.
 */
function trustedBirthtimeNs(stats: {
  birthtimeNs: bigint
  ctimeNs: bigint
  mtimeNs: bigint
}): string | undefined {
  const { birthtimeNs, ctimeNs, mtimeNs } = stats
  if (birthtimeNs <= 0n || birthtimeNs >= ctimeNs || birthtimeNs >= mtimeNs) return undefined
  return String(birthtimeNs)
}

/** Stable identity comparison: only the replacement-proof fields, never the
 * mutable directory metadata (mtime/size change with content). The inode and the creation time
 * must match, because an inode-reusing file system (ext4) gives a folder recreated at the same
 * path the old inode. The device number is only asked of a bookmark with no creation time yet: a
 * disk can get another one each time it is mounted (a second NVMe or USB disk, a btrfs subvolume,
 * an APFS volume), and the folder on it was not replaced. */
function sameRootIdentity(record: RootBookmarkRecord, fresh: RootIdentity): boolean {
  if (record.rootIdentity.inode !== fresh.identity.inode) return false
  // Compared against the raw value: the trust test only decides whether to record one, and a
  // recorded creation time never changes while the folder lives (even if its mtime is reset).
  if (record.rootBirthtimeNs !== undefined)
    return record.rootBirthtimeNs === fresh.identity.birthtimeNs
  return record.rootIdentity.device === fresh.identity.device
}

/** The creation-time field a record carries for this identity (omitted when unknown). */
function birthtimeField(fresh: RootIdentity): { rootBirthtimeNs?: string } {
  return fresh.birthtimeNs === undefined ? {} : { rootBirthtimeNs: fresh.birthtimeNs }
}

function pageOf(
  records: ReadonlyArray<RootBookmarkRecord>,
  cursor?: string,
  limit?: number
): RootBookmarkPage {
  if (
    limit !== undefined &&
    (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT)
  ) {
    throw new DevAuthorityError('limit_exceeded', `limit must be an integer 1..${MAX_PAGE_LIMIT}`)
  }
  const pageSize = limit ?? DEFAULT_PAGE_LIMIT
  let start = 0
  if (cursor !== undefined) {
    const decoded = Number(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (!Number.isSafeInteger(decoded) || decoded < 0) {
      throw new DevAuthorityError('not_found', 'unknown listing cursor')
    }
    start = decoded
  }
  const items = records.slice(start, start + pageSize)
  const nextCursor =
    start + pageSize < records.length
      ? Buffer.from(String(start + pageSize)).toString('base64url')
      : undefined
  return { items, ...(nextCursor ? { nextCursor } : {}), observedAt: nowIso() }
}

export function createRootBookmarkAuthority(options: {
  dataDir: string
  audit?: AuthorityAudit
  /**
   * Required. The durable, scope-bound, single-use owner-approval authority;
   * minting a root bookmark without one cannot prove owner consent.
   */
  approvalVerifier: OwnerApprovalVerifier
  /** The host platform whose absolute paths are accepted; tests pass `win32`. */
  platform?: NodeJS.Platform
}) {
  const { dataDir, audit, approvalVerifier } = options
  const platform = options.platform ?? process.platform
  if (!approvalVerifier) {
    // Startup guard for JavaScript callers that bypass the type.
    throw new DevAuthorityError(
      'auth_required',
      'the root bookmark authority requires an owner approval verifier'
    )
  }
  const storeDir = join(dataDir, 'dev-runtime', 'roots')
  const store = createDurableJsonStore<RootBookmarkRecord>({
    file: join(storeDir, 'bookmarks.json'),
    schemaVersion: 1,
    label: 'root bookmark',
  })

  function loadRecords(): RootBookmarkRecord[] {
    return [...store.load().records]
  }

  function persist(next: RootBookmarkRecord[]): void {
    store.save(next)
  }

  function log(
    action: string,
    subjectId: string,
    outcome: 'granted' | 'denied' | 'revoked' | 'recovered',
    detail?: Record<string, string>
  ): void {
    audit?.append({ action, subjectId, outcome, ...(detail ? { detail } : {}) })
  }

  /** Replace one record in the loaded list and persist durably. */
  function replace(
    current: RootBookmarkRecord,
    all: RootBookmarkRecord[],
    next: RootBookmarkRecord
  ): void {
    const index = all.findIndex((entry) => entry.id === current.id)
    if (index >= 0) all[index] = next
    persist(all)
  }

  function markDrifted(record: RootBookmarkRecord, all: RootBookmarkRecord[]): void {
    if (record.state === 'active') {
      replace(record, all, {
        ...record,
        state: 'stale',
        generation: record.generation + 1,
        version: record.version + 1,
      })
    }
  }

  function mint(input: {
    scope: DevScope
    label: string
    kind: 'directory' | 'repository'
    absolutePath: string
    approval?: OwnerApproval
  }): RootBookmarkRecord {
    const approval = requireApproval(input.approval, AUTHORIZE_ROOT_ACTION)
    const label = requireLabel(input.label, 'root bookmark')
    if (input.kind !== 'directory' && input.kind !== 'repository') {
      throw new DevAuthorityError(
        'invalid_state',
        'root bookmark kind must be directory or repository'
      )
    }
    const absolutePath = input.absolutePath
    if (
      typeof absolutePath !== 'string' ||
      absolutePath.length < 1 ||
      absolutePath.length > 4096 ||
      absolutePath.includes('\0') ||
      !isHostAbsolutePath(absolutePath, platform)
    ) {
      throw new DevAuthorityError('invalid_state', 'root bookmark requires an absolute host path')
    }
    // The bookmark binds the canonical real directory. The owner may pick a
    // path whose spelling traverses symlinks (macOS /var → /private/var), so
    // authorization canonicalizes; use-time validation is exact instead.
    const presented = lstatSync(absolutePath, { throwIfNoEntry: false })
    if (!presented) throw new DevAuthorityError('not_found', 'root path does not exist')
    let canonicalRoot: string
    try {
      canonicalRoot = realpathSync(absolutePath)
    } catch {
      throw new DevAuthorityError('not_found', 'root path does not resolve to a directory')
    }
    const canonical = statSync(canonicalRoot, { throwIfNoEntry: false })
    if (!canonical)
      throw new DevAuthorityError('not_found', 'root path does not resolve to a directory')
    if (!canonical.isDirectory()) {
      throw new DevAuthorityError('special_file_rejected', 'root path must be a directory')
    }
    const fresh = rootIdentityOf(canonicalRoot)
    const rootIdentity = fresh.identity

    const all = loadRecords()
    const existing = all.find(
      (entry) =>
        sameScope(entry.scope, input.scope) &&
        entry.state !== 'revoked' &&
        entry.canonicalRoot === canonicalRoot
    )
    // An active bookmark nobody checked since its folder was replaced is stale all the same.
    if (existing?.state === 'active' && sameRootIdentity(existing, fresh)) {
      // Idempotency does not waive the owner-approval contract. Consume the
      // fresh, action-bound approval even for a durable no-op so a forged
      // structural record can never receive a successful mutation response.
      approvalVerifier.consume(approval, input.scope, AUTHORIZE_ROOT_ACTION)
      return existing
    }
    if (existing) {
      approvalVerifier.consume(approval, input.scope, AUTHORIZE_ROOT_ACTION)
      // Owner re-authorization of the same canonical root refreshes identity.
      const { rootBirthtimeNs: _previous, ...rest } = existing
      const refreshed: RootBookmarkRecord = {
        ...rest,
        rootIdentity,
        ...birthtimeField(fresh),
        state: 'active',
        generation: existing.generation + 1,
        version: existing.version + 1,
      }
      replace(existing, all, refreshed)
      log('root.reauthorized', refreshed.id, 'recovered', { kind: input.kind })
      return refreshed
    }

    approvalVerifier.consume(approval, input.scope, AUTHORIZE_ROOT_ACTION)
    const record: RootBookmarkRecord = {
      id: newRecordId(),
      scope: { ...input.scope },
      label,
      kind: input.kind,
      canonicalRoot,
      rootIdentity,
      ...birthtimeField(fresh),
      state: 'active',
      generation: 1,
      version: 1,
      createdAt: nowIso(),
    }
    all.push(record)
    persist(all)
    log('root.minted', record.id, 'granted', {
      kind: input.kind,
      approvalMethod: approval.method,
    })
    return record
  }

  /** Authorize one host directory as a root bookmark on the caller's scope —
   *  the production add-project entry point served by
   *  `dev.project.authorizeRoot`. The owner's confirmation arrives over the
   *  scope-bound channel from the trusted window's authorize dialog; this
   *  authority then records its own fresh, single-use, action-bound issuance
   *  immediately before minting, so a caller can never supply or replay an
   *  approval reference and every authorization leaves durable ledger
   *  evidence. The presented path is validated before the issuance so a bad
   *  path cannot strand a ledger entry. Kind is observed, not asserted: a
   *  root containing `.git` is a repository, anything else a directory. */
  function authorize(input: {
    scope: DevScope
    absolutePath: string
    label?: string
  }): RootBookmarkRecord {
    if (
      typeof input.absolutePath !== 'string' ||
      input.absolutePath.length < 1 ||
      input.absolutePath.length > 4096 ||
      input.absolutePath.includes('\0') ||
      !isHostAbsolutePath(input.absolutePath, platform)
    ) {
      throw new DevAuthorityError('invalid_state', 'root bookmark requires an absolute host path')
    }
    let presented: ReturnType<typeof lstatSync> | undefined
    try {
      presented = lstatSync(input.absolutePath, { throwIfNoEntry: false })
    } catch (error) {
      throw unreadableRoot(error)
    }
    if (!presented) throw new DevAuthorityError('not_found', 'root path does not exist')
    let canonicalRoot: string
    try {
      canonicalRoot = realpathSync(input.absolutePath)
    } catch (error) {
      if (isPermissionError(error)) throw unreadableRoot(error)
      throw new DevAuthorityError('not_found', 'root path does not resolve to a directory')
    }
    const canonical = statSync(canonicalRoot, { throwIfNoEntry: false })
    if (!canonical)
      throw new DevAuthorityError('not_found', 'root path does not resolve to a directory')
    if (!canonical.isDirectory()) {
      throw new DevAuthorityError('special_file_rejected', 'root path must be a directory')
    }
    // Refused here, so a folder nobody can read never becomes a project that opens to nothing.
    try {
      accessSync(canonicalRoot, constants.R_OK | constants.X_OK)
    } catch (error) {
      throw unreadableRoot(error)
    }
    const kind = lstatSync(join(canonicalRoot, '.git'), { throwIfNoEntry: false })
      ? 'repository'
      : 'directory'
    const issuedAt = nowIso()
    const approval: OwnerApproval = {
      method: 'owner_dialog',
      reference: `authorize-root-${newRecordId()}`,
      scope: { ...input.scope },
      issuedAt,
      expiresAt: new Date(Date.parse(issuedAt) + AUTHORIZE_APPROVAL_LIFETIME_MS).toISOString(),
    }
    approvalVerifier.recordIssuance(approval, input.scope, AUTHORIZE_ROOT_ACTION)
    return mint({
      scope: input.scope,
      // A folder's name can be longer than a label, and `/` has none.
      label: (input.label || basename(canonicalRoot) || canonicalRoot).slice(0, 128).toWellFormed(),
      kind,
      absolutePath: input.absolutePath,
      approval,
    })
  }

  function revoke(input: {
    scope: DevScope
    bookmarkId: string
    expectedVersion: number
    reason?: string
  }): RootBookmarkRecord {
    const all = loadRecords()
    const record = findBookmark(all, input.scope, input.bookmarkId)
    if (!record) throw new DevAuthorityError('not_found', 'root bookmark not found')
    if (record.state === 'revoked') return record
    if (record.version !== input.expectedVersion) {
      throw new DevAuthorityError('stale_version', 'root bookmark version conflict', record.version)
    }
    const revoked: RootBookmarkRecord = {
      ...record,
      state: 'revoked',
      generation: record.generation + 1,
      version: record.version + 1,
      revokedAt: nowIso(),
      ...(input.reason ? { revokedReason: input.reason.slice(0, 256) } : {}),
    }
    replace(record, all, revoked)
    log('root.revoked', record.id, 'revoked')
    return revoked
  }

  /** The fail-closed recheck every consumer runs immediately before its side
   * effect. Returns only when the bookmark is active and its canonical root
   * still stat-matches the minted identity. */
  function validate(input: { scope: DevScope; bookmarkId: string }): RootBookmarkRecord {
    const all = loadRecords()
    const record = findBookmark(all, input.scope, input.bookmarkId)
    if (!record) throw new DevAuthorityError('not_found', 'root bookmark not found')
    if (record.state === 'revoked') {
      throw new DevAuthorityError('unauthorized_root', 'root bookmark has been revoked')
    }

    const presented = lstatSync(record.canonicalRoot, { throwIfNoEntry: false })
    if (!presented) {
      markDrifted(record, all)
      throw new DevAuthorityError('unauthorized_root', 'authorized root is missing on disk')
    }
    if (presented.isSymbolicLink()) {
      markDrifted(record, all)
      throw new DevAuthorityError('symlink_rejected', 'authorized root was replaced by a symlink')
    }
    if (!presented.isDirectory()) {
      markDrifted(record, all)
      throw new DevAuthorityError(
        'special_file_rejected',
        'authorized root is no longer a directory'
      )
    }
    const fresh = rootIdentityOf(record.canonicalRoot)
    if (!sameRootIdentity(record, fresh)) {
      markDrifted(record, all)
      throw new DevAuthorityError('identity_mismatch', 'authorized root was replaced on disk')
    }
    if (record.state === 'stale') {
      // Identity re-proven: bring the bookmark back without re-prompting.
      const restored: RootBookmarkRecord = {
        ...record,
        rootIdentity: fresh.identity,
        ...(record.rootBirthtimeNs === undefined ? birthtimeField(fresh) : {}),
        state: 'active',
        generation: record.generation + 1,
        version: record.version + 1,
      }
      replace(record, all, restored)
      log('root.restored', record.id, 'recovered')
      return restored
    }
    if (record.rootBirthtimeNs === undefined && fresh.birthtimeNs !== undefined) {
      // A bookmark minted before creation times were recorded (or while the folder was still
      // untouched since mkdir) gains one on its first successful check, with no re-prompt. It is
      // bookkeeping, not an owner-visible change, so version and generation stay as they are.
      const upgraded: RootBookmarkRecord = { ...record, rootBirthtimeNs: fresh.birthtimeNs }
      replace(record, all, upgraded)
      return upgraded
    }
    return record
  }

  /** Resolve one root-relative path to an exact host path with immediate
   * containment validation. Any symlink component below the root, escape
   * segment, or identity drift fails closed before the caller acts. */
  function resolvePath(input: { scope: DevScope; bookmarkId: string; relativePath: string }): {
    absolutePath: string
    identity: FileIdentityValue
    kind: PathKind
  } {
    const bookmark = validate(input)
    const relativePath = input.relativePath
    if (
      typeof relativePath !== 'string' ||
      relativePath.length < 1 ||
      relativePath.length > RELATIVE_PATH_MAX ||
      relativePath.includes('\0') ||
      relativePath.includes('\\') ||
      relativePath.startsWith('/') ||
      relativePath
        .split('/')
        .some((segment) => segment.length === 0 || segment === '.' || segment === '..')
    ) {
      throw new DevAuthorityError('path_escape', 'path escapes the authorized root')
    }
    const absolutePath = join(bookmark.canonicalRoot, relativePath)
    const presented = lstatSync(absolutePath, { throwIfNoEntry: false })
    if (!presented) throw new DevAuthorityError('not_found', 'path does not exist within the root')
    if (presented.isSymbolicLink()) {
      throw new DevAuthorityError('symlink_rejected', 'path must not traverse a symlink')
    }
    const real = realpathSync(absolutePath)
    if (real !== absolutePath) {
      // A parent component became a symlink after the bookmark was minted.
      throw new DevAuthorityError('symlink_rejected', 'path resolves through a symlinked parent')
    }
    const rootPrefix = bookmark.canonicalRoot.endsWith(sep)
      ? bookmark.canonicalRoot
      : bookmark.canonicalRoot + sep
    if (!real.startsWith(rootPrefix)) {
      throw new DevAuthorityError('path_escape', 'path escapes the authorized root')
    }
    const kind: PathKind = presented.isDirectory()
      ? 'directory'
      : presented.isFile()
        ? 'file'
        : 'special'
    return { absolutePath: real, identity: identityOf(real), kind }
  }

  function list(input: {
    scope: DevScope
    kind?: 'directory' | 'repository'
    cursor?: string
    limit?: number
  }): RootBookmarkPage {
    const filtered = loadRecords().filter(
      (entry) =>
        sameScope(entry.scope, input.scope) &&
        (input.kind === undefined || entry.kind === input.kind)
    )
    return pageOf(filtered, input.cursor, input.limit)
  }

  /** Every bookmark of the scope, revoked ones included. Host checks use this; `list` is one page. */
  function listAll(scope: DevScope): RootBookmarkRecord[] {
    return loadRecords().filter((entry) => sameScope(entry.scope, scope))
  }

  /**
   * The folder at `canonicalRoot` for this workspace, when the person already approved it in
   * another of their workspaces on this computer: a choice saved for the whole computer (the
   * worktree folder) holds in each of them. Never a folder approved by another account, one that
   * was replaced on disk since, or one the person removed from this workspace.
   */
  function carry(input: {
    scope: DevScope
    canonicalRoot: string
    label: string
  }): RootBookmarkRecord | undefined {
    const known = loadRecords().filter((entry) => entry.canonicalRoot === input.canonicalRoot)
    const own = known.filter((entry) => sameScope(entry.scope, input.scope))
    const active = own.find((entry) => entry.state === 'active')
    if (active) return active
    if (own.length > 0) return undefined
    const approved = known.find(
      (entry) =>
        entry.state === 'active' &&
        entry.scope.accountId === input.scope.accountId &&
        entry.scope.runtimeNodeId === input.scope.runtimeNodeId
    )
    if (!approved) return undefined
    try {
      validate({ scope: approved.scope, bookmarkId: approved.id })
      return authorize({
        scope: input.scope,
        absolutePath: input.canonicalRoot,
        label: input.label,
      })
    } catch (error) {
      if (error instanceof DevAuthorityError) return undefined
      throw error
    }
  }

  mkdirSync(storeDir, { recursive: true, mode: 0o700 })
  return Object.freeze({ mint, authorize, carry, revoke, validate, resolvePath, list, listAll })
}

export type RootBookmarkAuthority = ReturnType<typeof createRootBookmarkAuthority>

/** Every root bookmark of a scope, across `list`'s pages. A check that reads one page misses folders. */
export function everyRootBookmark(
  roots: Pick<RootBookmarkAuthority, 'list'>,
  input: { scope: DevScope; kind?: 'directory' | 'repository' }
): RootBookmarkRecord[] {
  const found: RootBookmarkRecord[] = []
  let cursor: string | undefined
  do {
    const page = roots.list({ ...input, limit: MAX_PAGE_LIMIT, ...(cursor ? { cursor } : {}) })
    found.push(...page.items)
    cursor = page.nextCursor
  } while (cursor)
  return found
}
