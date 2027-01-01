import { randomUUID } from 'node:crypto'
import { existsSync, lstatSync } from 'node:fs'
import { basename, join } from 'node:path'

import type {
  ArchiveRecord,
  DevCommand,
  DevError,
  DevOperation,
  DevRuntimePage,
  Project,
  ProjectRepoBinding,
  RuntimeSession,
  RuntimeSessionWork,
  LocalRuntimeSession,
  RemoteRuntimeSession,
  AnyRuntimeSession,
  Scope,
  SessionGroup,
  Worktree,
} from '../../../../../../packages/types/src/dev-runtime'
import {
  executionModeOfWorktreeKind,
  isExecutionMode,
  isSessionAccess,
  type ExecutionMode,
  type SessionAccess,
} from '../../../../../../packages/types/src/execution-mode'
import { LOCKED_REVIEW_UNAVAILABLE_HINTS } from '../../../../../../packages/types/src/locked-review'
import {
  decodeRuntimeSession,
  deviceFolderHostId,
  devOperationDecoders,
  isPiRuntimeSessionId,
} from '../../../../../../packages/types/src/dev-runtime'
import type { PiSessionResolver } from '../pi-sessions/resolver'
import type { ChannelAuthority, DevCommandHandler } from '../channel/authority'
import { DevAuthorityError } from '../authority'
import { createDurableSqliteStore } from '../host-store'
import { GitChildKilledError, runGit } from '../worktrees/git-run'
import { WorktreeError } from '../worktrees/errors'
import { nonInteractiveTransportEnv } from '../repos/managed'
import {
  admitCloneRemote,
  buildCloneUrl,
  classifyTransport,
  transportArgs,
  type CloneRemoteInput,
} from '../projects/clone-policy'
import type { NewProjectFolder } from '../projects/create-new'
import type { ProjectRootRefs } from '../project-roots'
import { worthArchiving } from './archive-policy'
import { projectPage } from './project-page'
import { authorityStoreFile, readOrBringBack } from './store-file'
import { keepGoodCopies } from '../../store-good-copy'
import {
  deleteSessionGroup,
  orderedSessionGroups,
  putSessionGroup,
  storedSessionGroupsValid,
  type SessionGroupPut,
} from './session-groups'
import { sha256Text } from '../sha256-text'
import { devError } from '../dev-error'
import { sameScope } from '../../../../../../packages/types/src/dev-runtime-scope'

type ProjectRepoBindingView = Readonly<{
  repoId: string
  rootBookmarkId: string
  canonicalRoot: string
  projectId: string
}>

export type ProjectSessionRuntime = Readonly<{
  providers: Partial<Record<DevOperation, DevCommandHandler>>
  /** Seeds or advances one binding; `project.id` is the cloud project id. */
  upsertProject(project: Project): void
  upsertSession(session: RuntimeSession, checkpointRestoreId?: string): void
  /** A restore-specific witness saved atomically with its session generation. */
  getCheckpointRestoreCommit(restoreId: string): SessionRestoreCommit | undefined
  /** Read-only resolution for sibling slices (e.g. the harness substrate);
   * it grants no authority — every gated operation re-checks its own
   * scope/resource/generation bindings after resolving the record. */
  getSession(runtimeSessionId: string): LocalRuntimeSession | undefined
  /** Every local session, archived ones too (read-only, as `getSession`). */
  localSessions(): readonly LocalRuntimeSession[]
  /**
   * Records that an agent was prompted in a session (a delivered user prompt, an agent turn, or a
   * line typed to an agent in one of its terminals; archive-policy.ts). Durable and one-way; it
   * changes neither the generation nor the version, so nothing bound to either goes stale.
   * Unknown and remote sessions are ignored.
   */
  markSessionActive(runtimeSessionId: string): void
  getRemoteSession(runtimeSessionId: string): RemoteRuntimeSession | undefined
  attachRemoteSession(
    input: {
      intentId: string
      delegationId: string
    },
    reauthorize?: () => Promise<() => void>
  ): Promise<RemoteRuntimeSession>
  /** Read-only resolution for the repository registry (#398): the binding
   * triples minted at import, one per project that binds the repo. They name
   * the authorized bookmark and canonical root; they prove nothing at use
   * time — the repo registry re-proves containment and identity through the
   * roots authority itself. */
  findRepoBindings(repoId: string): readonly ProjectRepoBindingView[]
  /** `dev.project.clone` pre-check: the cloud project id is a lowercase UUID
   * with no local binding yet (`identity_mismatch` otherwise). */
  assertUnboundProjectId(projectId: string): void
  /** `dev.project.clone` commit: bind one managed bare clone to an unbound
   * cloud project id. Re-checks the id under the same record write, so a
   * concurrent bind loses with `identity_mismatch`. */
  bindManagedClone(input: {
    projectId: string
    repoId: string
    canonicalRoot: string
    defaultBaseRef?: string
  }): Project
  /** Every binding in the scope, as the wire records `dev.project.list` returns. */
  listProjects(): readonly Project[]
  /**
   * Adds a folder on this computer to a project (adea#316): an authorized root becomes one more
   * repository binding of the project, or its first one when the project has none here yet. The
   * root is bound once across projects, as import binds it.
   */
  addLocalRepo(input: { projectId: string; rootBookmarkId: string; canonicalRoot: string }): Project
  /**
   * Removes a folder on this computer from a project: one of its repository bindings other than
   * the first (the project's main folder leaves with the project). Refused with `invalid_state`
   * while a session of the project not archived is bound to it. `beforeRemove` runs once the
   * register's own checks pass and before anything is written, with the projects as they will
   * be; it refuses by throwing and releases what else the composition keeps for the repository.
   * The root bookmark is left authorized: the folder stays on disk and can be added again.
   */
  removeLocalRepo(input: {
    projectId: string
    repoId: string
    beforeRemove?: (
      remaining: ReadonlyArray<Readonly<{ projectId: string; repoIds: readonly string[] }>>
    ) => void
  }): Project
  /** Test/ops introspection: the durable archive journal, oldest first. */
  archiveRecords(): readonly ArchiveRecord[]
  /** A workspace deletion must never turn a live session into fabricated
   * completion. Archived metadata alone is not proof that its process exited. */
  workspaceDeletionBlockers(): readonly string[]
  /** Archives idle sessions and detaches cloud-project bindings in one write.
   * Harness-owned files and history stay at their original locations. */
  archiveWorkspaceForDeletion(detachProjects?: boolean): number
  workspaceDeletionSessions(): readonly RuntimeSession[]
  workspaceDeletionProjects(): readonly Project[]
}>

/**
 * The canonical project/runtime-session authority shared by Dev View and Chat.
 *
 * One v2 snapshot record commits project bindings, sessions, and the archive
 * journal together, so `dev.session.archive`/`dev.session.unarchive` persist
 * the session flip and its `ArchiveRecord` in one SQLite transaction. A
 * binding is keyed by the cloud project id and holds only local facts
 * (repositories, base ref, lifecycle): the cloud owns project names, order,
 * and grouping. The authority database uses WAL/full sync. Records written by
 * the v1 schema (groups, local project names) live in differently named files
 * and are left on disk unread — never migrated, rewritten, or deleted.
 *
 * Every mutation enforces the scope triple (a foreign scope is
 * `unauthorized`, never a silent drop), the ownership epoch
 * (`stale_generation` for a lower generation), and optimistic concurrency
 * (`stale_version` for a non-advancing version). Reads fail closed on a stored
 * record that no longer decodes (`corrupt_state`); unknown state is never
 * coerced into success.
 */

/** What the register asks of the host's Sandbox sessions (adea#329). */
type SandboxSessionStarter = Readonly<{
  assertReady(access?: SessionAccess): Promise<void>
  start(
    session: Readonly<{
      id: string
      projectId: string
      worktreeId: string
      access?: SessionAccess
    }>
  ): void
  /** Makes the warm sandbox for a project whose default is Sandbox (background). */
  prewarm?(projectId?: string): void
}>

/** One local repository binding for a cloud project. */
type ProjectBinding = Readonly<{
  /** The cloud project id (opaque lowercase UUID supplied by the client). */
  projectId: string
  repoIds: string[]
  /** Authoritative repository bindings minted at import. */
  repos?: ProjectRepoBinding[]
  preferredRuntimeNodeId?: string
  defaultBaseRef?: string
  bootstrapWorkflowId?: string
  defaultHarnessId?: string
  /** The project's execution mode override (adea#325); absent uses the machine default. */
  executionMode?: ExecutionMode
  lifecycle: Project['lifecycle']
  version: number
}>

type AuthorityRecord = Readonly<{
  scope: Scope
  projects: ProjectBinding[]
  sessions: AnyRuntimeSession[]
  archiveRecords: ArchiveRecord[]
  checkpointRestoreCommits?: ReadonlyArray<SessionRestoreCommit>
  /** Prior observed owner incarnations prevent an old owner from being reattached. */
  remoteOwnerHistory?: ReadonlyArray<{ sessionId: string; ownerInstanceIds: readonly string[] }>
  /** Session groups (adea#397): links to sessions, kept beside them in the same record. */
  sessionGroups?: readonly SessionGroup[]
  /** One canonical session per create key within the protocol retention window. */
  sessionCreates?: ReadonlyArray<{
    keyHash: string
    bodyHash: string
    sessionId: string
    createdAt: string
  }>
}>

type SessionRestoreCommit = Readonly<{
  restoreId: string
  runtimeSessionId: string
  generation: number
  version: number
}>

/**
 * 3: each runtime session is its own row beside the authority row, whose `sessions` is empty. A
 * version-2 row (every session inside it) is still read and moved to rows on first open, in one
 * transaction; a build that only knows version 2 refuses a version-3 row rather than reading it as
 * a store with no sessions.
 */
const AUTHORITY_SCHEMA_VERSION = 3
const AUTHORITY_SCHEMA_VERSIONS_READ = [2] as const
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
/** How long a bound project's reply waits for its repository to be proven and its checkout listed. */
const ADOPTION_WAIT_MS = 5_000

/** The bounded clone window: a shallow clone of a normal repository is
 *  seconds of work; a loaded host or a large default branch gets a full
 *  minute before the child is abandoned. The runner enforces it. */
const GIT_CLONE_TIMEOUT_MS = 60_000

const SESSION_CREATE_RETENTION_MS = 7 * 24 * 60 * 60 * 1_000
const HASH_PATTERN = /^[0-9a-f]{64}$/

const PROJECT_STATES: ReadonlySet<string> = new Set([
  'importing',
  'cloning',
  'scanning',
  'ready',
  'archived',
  'failed',
])
const SESSION_STATES: ReadonlySet<string> = new Set([
  'preparing',
  'ready',
  'active',
  'disconnected',
  'completed',
  'failed',
  'cancelled',
])
const ARCHIVE_STATES: ReadonlySet<string> = new Set(['archived', 'restoring', 'restored'])
/** Session states that still reference execution; archive refuses while any
 * session on the project is in one of these and not itself archived. */
const LIVE_SESSION_STATES: ReadonlySet<string> = new Set([
  'preparing',
  'ready',
  'active',
  'disconnected',
])
const SESSION_PROJECTIONS: ReadonlySet<string> = new Set([
  'structured',
  'authenticated_hook',
  'terminal_fallback',
])

function isScope(value: unknown): value is Scope {
  const record = value as Scope | undefined
  return (
    typeof record === 'object' &&
    record !== null &&
    typeof record.accountId === 'string' &&
    typeof record.workspaceId === 'string' &&
    typeof record.runtimeNodeId === 'string'
  )
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
}

const corruptRecord = () =>
  new DevAuthorityError('corrupt_state', 'authority store record failed to decode')

/** Structural decode of one stored session; whose it is is checked by `validateStoredRecord`. */
function isReadableSession(value: unknown): value is AnyRuntimeSession {
  const session = value as AnyRuntimeSession | null | undefined
  if (typeof session !== 'object' || session === null) return false
  if (session.kind === 'control_plane_remote') {
    try {
      decodeRuntimeSession(session)
      return true
    } catch {
      return false
    }
  }
  return (
    typeof session.id === 'string' &&
    typeof session.projectId === 'string' &&
    typeof session.repoId === 'string' &&
    typeof session.worktreeId === 'string' &&
    typeof session.archived === 'boolean' &&
    SESSION_STATES.has(session.lifecycle) &&
    SESSION_PROJECTIONS.has(session.projection) &&
    isPositiveInteger(session.version) &&
    isPositiveInteger(session.generation) &&
    (session.executionMode === undefined || isExecutionMode(session.executionMode)) &&
    (session.access === undefined || isSessionAccess(session.access))
  )
}

/**
 * Structural decode of a stored record; anything else is `corrupt_state`. `unreadable` names the
 * sessions whose own row was passed over: their owner history is kept.
 */
function validateStoredRecord(
  record: AuthorityRecord,
  unreadable: ReadonlySet<string>,
  sessionsPrevalidated = false
): void {
  const fail = corruptRecord
  if (!isScope(record.scope)) throw fail()
  if (!Array.isArray(record.projects)) throw fail()
  if ('groups' in record) throw fail()
  if (!Array.isArray(record.sessions) || !Array.isArray(record.archiveRecords)) throw fail()
  if (record.remoteOwnerHistory !== undefined) {
    if (!Array.isArray(record.remoteOwnerHistory) || record.remoteOwnerHistory.length > 1000)
      throw fail()
    const sessions = new Set<string>()
    let sessionsById: Map<string, AnyRuntimeSession> | undefined
    for (const history of record.remoteOwnerHistory) {
      if (
        !history ||
        typeof history.sessionId !== 'string' ||
        sessions.has(history.sessionId) ||
        !Array.isArray(history.ownerInstanceIds) ||
        history.ownerInstanceIds.length > 128 ||
        history.ownerInstanceIds.some(
          (id: unknown) => typeof id !== 'string' || !UUID_PATTERN.test(id)
        ) ||
        new Set(history.ownerInstanceIds).size !== history.ownerInstanceIds.length
      )
        throw fail()
      sessions.add(history.sessionId)
      if (unreadable.has(history.sessionId)) continue
      if (sessionsById === undefined) {
        sessionsById = new Map<string, AnyRuntimeSession>()
        for (const item of record.sessions) {
          if (!item || typeof item !== 'object') continue
          if (!sessionsById.has(item.id)) sessionsById.set(item.id, item)
        }
      }
      const session = sessionsById.get(history.sessionId)
      if (
        !session ||
        session.kind !== 'control_plane_remote' ||
        !session.remote ||
        history.ownerInstanceIds.includes(session.remote.ownerInstanceId)
      )
        throw fail()
    }
  }
  if (record.checkpointRestoreCommits !== undefined) {
    if (
      !Array.isArray(record.checkpointRestoreCommits) ||
      record.checkpointRestoreCommits.length > 1000
    )
      throw fail()
    const restoreIds = new Set<string>()
    for (const commit of record.checkpointRestoreCommits) {
      if (
        !commit ||
        typeof commit !== 'object' ||
        !UUID_PATTERN.test(commit.restoreId) ||
        typeof commit.runtimeSessionId !== 'string' ||
        !isPositiveInteger(commit.generation) ||
        !isPositiveInteger(commit.version) ||
        restoreIds.has(commit.restoreId)
      )
        throw fail()
      restoreIds.add(commit.restoreId)
    }
  }
  if (record.sessionGroups !== undefined && !storedSessionGroupsValid(record.sessionGroups))
    throw fail()
  if (record.sessionCreates !== undefined) {
    if (!Array.isArray(record.sessionCreates)) throw fail()
    for (const created of record.sessionCreates) {
      if (
        typeof created !== 'object' ||
        created === null ||
        !HASH_PATTERN.test(created.keyHash) ||
        !HASH_PATTERN.test(created.bodyHash) ||
        typeof created.sessionId !== 'string' ||
        typeof created.createdAt !== 'string' ||
        !Number.isFinite(Date.parse(created.createdAt))
      )
        throw fail()
    }
  }
  const scope = record.scope
  const scopeKeys = Object.keys(scope)
  const canonicalScope =
    scopeKeys.length === 3 &&
    scopeKeys[0] === 'accountId' &&
    scopeKeys[1] === 'workspaceId' &&
    scopeKeys[2] === 'runtimeNodeId'
  let scopeJson: string | undefined
  const inScope = (candidate: unknown): boolean => {
    if (!isScope(candidate)) return false
    if (canonicalScope) {
      if (
        candidate.accountId === scope.accountId &&
        candidate.workspaceId === scope.workspaceId &&
        candidate.runtimeNodeId === scope.runtimeNodeId
      ) {
        const keys = Object.keys(candidate)
        if (
          keys.length === 3 &&
          keys[0] === 'accountId' &&
          keys[1] === 'workspaceId' &&
          keys[2] === 'runtimeNodeId'
        )
          return true
      }
    }
    scopeJson ??= JSON.stringify(scope)
    return JSON.stringify(candidate) === scopeJson
  }
  const positive = (value: unknown) => isPositiveInteger(value)
  for (const project of record.projects) {
    if (
      typeof project !== 'object' ||
      project === null ||
      typeof project.projectId !== 'string' ||
      !UUID_PATTERN.test(project.projectId) ||
      'name' in project ||
      'groupIds' in project ||
      !Array.isArray(project.repoIds) ||
      project.repoIds.some((id) => typeof id !== 'string') ||
      (project.repos !== undefined && !Array.isArray(project.repos)) ||
      !PROJECT_STATES.has(project.lifecycle) ||
      !positive(project.version) ||
      (project.executionMode !== undefined && !isExecutionMode(project.executionMode))
    )
      throw fail()
  }
  for (const session of record.sessions)
    if ((!sessionsPrevalidated && !isReadableSession(session)) || !inScope(session.scope))
      throw fail()
  for (const archive of record.archiveRecords) {
    if (
      typeof archive !== 'object' ||
      archive === null ||
      typeof archive.id !== 'string' ||
      typeof archive.runtimeSessionId !== 'string' ||
      typeof archive.worktreeId !== 'string' ||
      typeof archive.archivedAt !== 'string' ||
      typeof archive.archivedBy !== 'string' ||
      !ARCHIVE_STATES.has(archive.state) ||
      !positive(archive.generation) ||
      !inScope(archive.scope)
    )
      throw fail()
  }
}

/**
 * The execution mode a new session records: the one its checkout proves (the project's own
 * checkout is Local, a worktree is Worktree). A requested mode that the checkout does not prove is
 * refused rather than recorded. Sandbox needs this host's Sandbox provider and starts from the
 * project's main checkout (the sandbox is its clone).
 */
export function sessionCreateExecutionMode(
  requested: ExecutionMode | undefined,
  worktreeKind: Worktree['kind'] | undefined,
  sandboxProvider = false
): ExecutionMode | undefined {
  if (requested === 'sandbox') {
    if (!sandboxProvider)
      throw devError('capability_unavailable', 'sandbox sessions are not available on this machine')
    // A sandbox is cloned from the project's main checkout, never from a worktree.
    if (worktreeKind !== undefined && worktreeKind !== 'primary')
      throw devError('identity_mismatch', 'a sandbox session starts from the main checkout')
    return 'sandbox'
  }
  const proven = worktreeKind ? executionModeOfWorktreeKind(worktreeKind) : undefined
  if (requested !== undefined && proven !== undefined && requested !== proven)
    throw devError(
      'identity_mismatch',
      `a ${requested} session cannot start in a ${worktreeKind} checkout`
    )
  return proven ?? requested
}

/**
 * A binding with `changes` applied and its execution mode override set (a mode), cleared (null:
 * "Use machine default") or left as it was (undefined).
 */
function withExecutionMode(
  binding: ProjectBinding,
  mode: ExecutionMode | null | undefined,
  changes: Partial<ProjectBinding>
): ProjectBinding {
  const next: ProjectBinding = { ...binding, ...changes }
  if (mode === undefined) return next
  const entries = Object.entries(next).filter(([key]) => key !== 'executionMode')
  return {
    ...(Object.fromEntries(entries) as ProjectBinding),
    ...(mode !== null ? { executionMode: mode } : {}),
  }
}

function page<T>(items: T[], nextCursor?: string): DevRuntimePage<T> {
  return {
    items,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
    observedAt: new Date().toISOString(),
  }
}

function requireScope(command: DevCommand, scope: Scope): void {
  if (!sameScope(command.scope, scope))
    throw new DevAuthorityError('unauthorized', 'project/session scope is not authorized')
}

/** The envelope resource for runtime_session operations must name this
 * session at its current generation: a stale or foreign binding is refused
 * before the provider touches the record. */
function requireSessionResource(command: DevCommand, session: RuntimeSession): void {
  const resource = command.resource
  if (resource === undefined) {
    throw devError('identity_mismatch', 'operation requires a runtime_session resource binding')
  }
  if (resource.kind !== 'runtime_session') {
    throw devError('identity_mismatch', 'resource kind must be runtime_session')
  }
  if (resource.id !== session.id) {
    throw devError('identity_mismatch', 'resource id does not match the request body')
  }
  if (resource.generation !== session.generation) {
    throw devError('stale_generation', 'resource generation does not match the session record')
  }
}

/** Project operations carry a project resource binding. Projects fence
 * through their optimistic version alone, so the envelope's numeric
 * generation must equal that version (spec: a record without a `generation`
 * field binds its resource generation to its `version`). */
function requireProjectResource(command: DevCommand, projectId: string): void {
  const resource = command.resource
  if (resource === undefined) {
    throw devError('identity_mismatch', 'operation requires a project resource binding')
  }
  if (resource.kind !== 'project') {
    throw devError('identity_mismatch', 'resource kind must be project')
  }
  if (resource.id !== projectId) {
    throw devError('identity_mismatch', 'resource id does not match the request body')
  }
}

function archiveRecord(
  session: LocalRuntimeSession,
  scope: Scope,
  state: ArchiveRecord['state'],
  reason?: string
): ArchiveRecord {
  return {
    id: randomUUID(),
    scope,
    runtimeSessionId: session.id,
    worktreeId: session.worktreeId,
    state,
    archivedAt: new Date().toISOString(),
    archivedBy: 'desktop-owner',
    generation: session.generation,
    ...(reason ? { reason } : {}),
    ...(state === 'restored' ? { restoredAt: new Date().toISOString() } : {}),
  }
}

/** The store is small, and a session made since the copy is lost with a damaged store. */
const STORE_COPY_EVERY_MS = 60 * 60_000

/** One scope's project and session store, and how it is read. Opening it writes nothing. */
export function authorityStore(input: Readonly<{ dataDir: string; scope: Scope }>) {
  const storeFile = authorityStoreFile(input.dataDir, input.scope)
  const store = createDurableSqliteStore<AuthorityRecord>({
    file: storeFile,
    schemaVersion: AUTHORITY_SCHEMA_VERSION,
    readableSchemaVersions: AUTHORITY_SCHEMA_VERSIONS_READ,
    label: 'project/session authority',
    scope: input.scope,
  })
  const emptyRecord = (): AuthorityRecord => ({
    scope: input.scope,
    projects: [],
    sessions: [],
    archiveRecords: [],
    sessionCreates: [],
  })
  const read = () => {
    const loaded = store.load()
    const storedRow = loaded.records[0]
    const rowsFormat = storedRow !== undefined && loaded.schemaVersion === AUTHORITY_SCHEMA_VERSION
    // One damaged session row must not hide every project and session. It stays in the store unread.
    const rows = rowsFormat
      ? store.loadItems((id, value) => isReadableSession(value) && value.id === id)
      : undefined
    const unreadable: ReadonlySet<string> = new Set(rows?.unreadable)
    const record: AuthorityRecord = storedRow
      ? {
          ...storedRow,
          sessions: rows
            ? rows.items.map((item) => item.value as AnyRuntimeSession)
            : storedRow.sessions,
        }
      : emptyRecord()
    // The row of a version-3 store holds no sessions; sessions found there are not this format.
    if (rowsFormat && storedRow.sessions.length > 0)
      throw new DevAuthorityError('corrupt_state', 'authority row holds sessions beside its rows')
    validateStoredRecord(record, unreadable, rowsFormat)
    if (!sameScope(record.scope, input.scope))
      throw new DevAuthorityError(
        'corrupt_state',
        'authority store belongs to another account/workspace/runtime node'
      )
    return { record, rowsFormat, storedRow, unreadable }
  }
  return { storeFile, store, emptyRecord, read }
}

export function registerProjectSessionRuntime(input: {
  assertSessionInputAvailable?: (runtimeSessionId: string) => void
  authority: ChannelAuthority
  dataDir: string
  scope: Scope
  /** Host-owned fresh product read. Renderer-provided observations are never accepted. */
  readRemoteChild?: (selector: {
    intentId: string
    delegationId: string
  }) => Promise<{ workspaceId: string; remote: RemoteRuntimeSession['remote'] }>
  /** Rechecks the active host identity after each network await. */
  assertRemoteScopeCurrent?: () => void
  /** This workspace's Pi sessions, resolved from the Pi host on each read; never stored here. */
  piSessions?: PiSessionResolver
  /** Shell event bus; session changes publish so Chat and Dev share them. */
  publish?: (event: string, payload: unknown) => void
  /** Fail-closed creation hook: the composition proves the worktree exists
   *  and belongs to this scope before a session record is created, and names
   *  the folder the session will work in (the worktree's root). */
  validateSessionCreation?: (body: {
    projectId: string
    repoId: string
    worktreeId: string
  }) => void | Readonly<{ folderPath?: string; worktreeKind?: Worktree['kind'] }>
  /**
   * Sandbox sessions (adea#329), when this host has a Sandbox provider. Create refuses with the
   * provider's capability state before any record exists, then starts the session's sandbox in
   * the background. Absent, a Sandbox session is refused.
   */
  sandbox?: () => SandboxSessionStarter | undefined
  /**
   * Fail-closed import hook (#398): the composition resolves an authorized
   * root bookmark through the roots authority and returns its canonical
   * root. Any refusal (unknown, revoked, drifted, replaced) throws before
   * the register touches the record; client-supplied paths never reach it.
   */
  resolveImportRoot?: (rootBookmarkId: string) => { canonicalRoot: string }
  /**
   * Bookmark-minting hook for the clone-URL import kind (`dev.project.clone`):
   * after a bounded clone lands inside an authorized destination root, the
   * composition mints the clone's bookmark through the roots authority (the
   * owner's approve action is the command itself, issued over the
   * scope-bound channel). Absent, the clone kind refuses `unavailable`
   * instead of importing an unauthorized path.
   */
  authorizeRoot?: (absolutePath: string, label: string) => { id: string }
  /**
   * Remove project (`dev.project.unbind`) hands the composition the root
   * bookmarks the removed project bound and the projects that remain, so
   * it revokes each one no remaining project still uses and retires the
   * repository and worktree records only the removed project used (files
   * on disk stay). It runs before the
   * binding goes: a failure leaves the project bound (and its root possibly
   * revoked), never an unbound project whose folder access stays active.
   * It may return what is left to do once the binding is gone (ending the project's terminals);
   * the command replies after that settles.
   */
  releaseProjectRoots?: (released: {
    removed: ProjectRootRefs
    remaining: readonly ProjectRootRefs[]
  }) => void | (() => Promise<void>)
  /**
   * Archive session (`dev.session.archive`, also how a session tab with activity closes) ends the
   * session's terminals and their harness runs once the archive is saved: an archived session is
   * off every list, so a shell or agent left running there has no pane, no tab and no way to be
   * stopped short of removing the project. Restoring it from the archive shelf opens a new shell.
   * The command replies after it settles; a failure there never undoes the archive.
   */
  releaseSessionTerminals?: (runtimeSessionId: string) => Promise<void>
  /**
   * Delete session (`dev.session.delete`) removes what the session ran in when that is its own
   * (a Sandbox session's sandbox: its work exported, then removed with its remote and refs). Runs
   * before the record goes; a failure refuses the delete, so the sandbox is never forgotten while
   * it still exists (#336 Q18/Q32). Absent or undefined for a session with nothing of its own.
   */
  removeSessionEnvironment?: (session: RuntimeSession) => Promise<void> | undefined
  /**
   * `dev.session.get { includeWork: true }`: the unsaved work a delete would take out of the
   * session's own environment (a Sandbox session's guest), for its confirmation (#336 Q18).
   * Undefined for a session with nothing of its own.
   */
  readSessionWork?: (session: RuntimeSession) => Promise<RuntimeSessionWork> | undefined
  /** The branch a session works on when its worktree's is not its own (a Sandbox session's). */
  sessionBranch?: (session: RuntimeSession) => string | undefined
  /** Restore (`dev.session.unarchive`) takes the session's own environment out of the archive. */
  restoreSessionEnvironment?: (session: RuntimeSession) => Promise<void> | undefined
  /**
   * `dev.project.createNew` (the project picker's New project, ported from T3
   * Code): the composition creates a named folder under the owner's projects
   * folder and starts a Git repository in it. Absent, New project refuses
   * `unavailable`.
   */
  createNewProjectFolder?: (name: string) => Promise<NewProjectFolder>
  /**
   * Test seam: inject the bounded clone runner; production shells out to the
   * real bounded git runner. Returns the child's exit code.
   */
  runClone?: (args: {
    argv: readonly string[]
    cwd: string
  }) => Promise<{ exitCode: number; stderr?: string }>
  /**
   * `dev.project.clone` with `mode: 'managed'` (remote-only projects): the
   * composition's managed clone authority places a bare clone under the
   * owner-only app-data root. Absent, the managed mode refuses `unavailable`.
   */
  managedClone?: (request: {
    projectId: string
    remote: CloneRemoteInput
    credentialRefId?: string
    defaultBaseRef?: string
  }) => Promise<Project>
  /**
   * Test-only: admit `file://` clone remotes (fixture origins) in both clone
   * modes. The shipped shell composition never sets it.
   */
  allowLocalCloneRemotes?: boolean
  /**
   * Unbind side effects for managed bare clones (remote-only projects). The
   * register calls `prepare` after its own refusals (version, live
   * sessions) and before removing the binding; a refusal there leaves the
   * binding intact. `commit` runs after the binding is durably removed and
   * `rollback` when that write fails. Unbinding an ordinary binding never
   * calls this hook and never touches files.
   */
  managedUnbind?: (project: Project) => Promise<
    | Readonly<{
        commit(): void
        rollback(): void
      }>
    | undefined
  >
  /**
   * Bound-project notification (auto-adopt): the register fires it once,
   * after a binding is durably written by `dev.project.import`,
   * `dev.project.create`, or the checkout-clone import path. The hook is
   * never awaited past a short bound — `dev.project.import` and
   * `dev.project.clone` wait up to ADOPTION_WAIT_MS for a promise the hook
   * returns, so the reply lands with the project's checkout already listed
   * and a session can start on it at once — and the register contains a
   * synchronous throw, so the binding always stands even when the hook
   * fails. It never runs for `bindManagedClone` (the
   * managed path writes the registry record itself) and never runs again
   * on load: auto-adopt is an import/creation side effect, not a
   * reconciler, so removing a registry record is never silently undone.
   */
  onProjectBound?: (project: Project) => void | Promise<unknown>
}): ProjectSessionRuntime {
  const { storeFile, store, emptyRecord, read } = authorityStore(input)
  const opened = readOrBringBack(storeFile, read)
  const { rowsFormat, storedRow, unreadable } = opened
  let { record } = opened
  keepGoodCopies(storeFile, STORE_COPY_EVERY_MS, (line) => console.error(`[dev-runtime] ${line}`))

  /**
   * What the store holds, by reference: records are replaced, never changed in place, so a
   * session object that is still the one written is unchanged, and the authority row needs no
   * write while none of its parts was replaced.
   */
  let persistedSessions = new Map<string, AnyRuntimeSession>()
  let persistedSessionsSource: AuthorityRecord['sessions'] | undefined
  let persistedRow: AuthorityRecord | undefined
  const rowOf = (from: AuthorityRecord): AuthorityRecord => ({ ...from, sessions: [] })
  const rowChanged = (from: AuthorityRecord) =>
    persistedRow === undefined ||
    (Object.keys(from) as (keyof AuthorityRecord)[]).some(
      (key) => key !== 'sessions' && from[key] !== persistedRow![key]
    ) ||
    (Object.keys(persistedRow) as (keyof AuthorityRecord)[]).some((key) => !(key in from))
  const remember = (from: AuthorityRecord) => {
    if (from.sessions !== persistedSessionsSource) {
      const next = new Map<string, AnyRuntimeSession>()
      for (const session of from.sessions) next.set(session.id, session)
      persistedSessions = next
      persistedSessionsSource = from.sessions
    }
    persistedRow = from
  }
  if (storedRow && !rowsFormat)
    // A version-2 store: every session moves to its own row in the same transaction that stamps
    // the row version 3, so a crash leaves the old store or the new one.
    store.commit({
      records: [rowOf(record)],
      upserts: record.sessions.map((session) => ({ id: session.id, value: session })),
      replaceItems: true,
    })
  if (storedRow) remember(record)

  /**
   * Derived read views over the immutable record arrays. Records are replaced on every write, so
   * a cached view keyed by its source array is rebuilt only when that array changes; repeated
   * unchanged refreshes reuse it without rescanning or resorting.
   */
  let sessionsView:
    | {
        sessions: AuthorityRecord['sessions']
        local?: LocalRuntimeSession[]
        sortedLocal?: LocalRuntimeSession[]
        sortedLive?: LocalRuntimeSession[]
        sortedArchived?: LocalRuntimeSession[]
        emptyArchived?: LocalRuntimeSession[]
        byProject?: Map<string, LocalRuntimeSession[]>
        byWorktree?: Map<string, LocalRuntimeSession[]>
        liveBlockerIds?: string[]
      }
    | undefined
  const currentSessionsView = () => {
    if (sessionsView?.sessions !== record.sessions) sessionsView = { sessions: record.sessions }
    return sessionsView
  }
  const localSessionEntries = (view = currentSessionsView()): LocalRuntimeSession[] => {
    if (!view.local)
      view.local = view.sessions.filter(
        (entry): entry is LocalRuntimeSession => entry.kind !== 'control_plane_remote'
      )
    return view.local
  }
  const compareSessionIds = (left: { id: string }, right: { id: string }) =>
    left.id < right.id ? -1 : left.id > right.id ? 1 : 0
  const sortedLocalEntries = (view = currentSessionsView()): LocalRuntimeSession[] => {
    if (!view.sortedLocal) view.sortedLocal = localSessionEntries(view).toSorted(compareSessionIds)
    return view.sortedLocal
  }
  const sortedEntriesByArchive = (archived: boolean, view = currentSessionsView()) => {
    if (archived) {
      view.sortedArchived ??= sortedLocalEntries(view).filter((entry) => entry.archived === true)
      return view.sortedArchived
    }
    view.sortedLive ??= sortedLocalEntries(view).filter((entry) => entry.archived === false)
    return view.sortedLive
  }
  const sessionMapByField = (
    field: 'projectId' | 'worktreeId',
    view = currentSessionsView()
  ): Map<string, LocalRuntimeSession[]> => {
    if (field === 'projectId') {
      if (!view.byProject) {
        const map = new Map<string, LocalRuntimeSession[]>()
        for (const entry of sortedLocalEntries(view)) {
          const list = map.get(entry.projectId)
          if (list) list.push(entry)
          else map.set(entry.projectId, [entry])
        }
        view.byProject = map
      }
      return view.byProject
    }
    if (!view.byWorktree) {
      const map = new Map<string, LocalRuntimeSession[]>()
      for (const entry of sortedLocalEntries(view)) {
        const list = map.get(entry.worktreeId)
        if (list) list.push(entry)
        else map.set(entry.worktreeId, [entry])
      }
      view.byWorktree = map
    }
    return view.byWorktree
  }
  const emptyArchivedEntries = (view = currentSessionsView()): LocalRuntimeSession[] => {
    if (!view.emptyArchived)
      view.emptyArchived = localSessionEntries(view).filter(
        (entry) => entry.archived && !worthArchiving(entry)
      )
    return view.emptyArchived
  }
  const liveBlockerIds = (view = currentSessionsView()): string[] => {
    if (!view.liveBlockerIds) {
      const ids: string[] = []
      for (const entry of view.sessions)
        if (
          entry.kind !== 'control_plane_remote' &&
          !entry.archived &&
          LIVE_SESSION_STATES.has(entry.lifecycle)
        )
          ids.push(entry.id)
      view.liveBlockerIds = ids
    }
    return view.liveBlockerIds
  }

  let projectsView:
    | {
        projects: AuthorityRecord['projects']
        byId?: Map<string, ProjectBinding>
        rootBookmarks?: Set<string | undefined>
        repoBindings?: Map<string, ProjectRepoBindingView[]>
      }
    | undefined
  const currentProjectsView = () => {
    if (projectsView?.projects !== record.projects) projectsView = { projects: record.projects }
    return projectsView
  }
  const projectsById = (): Map<string, ProjectBinding> => {
    const view = currentProjectsView()
    if (!view.byId) {
      const byId = new Map<string, ProjectBinding>()
      for (const entry of view.projects)
        if (!byId.has(entry.projectId)) byId.set(entry.projectId, entry)
      view.byId = byId
    }
    return view.byId
  }
  const rootBookmarkIsBound = (rootBookmarkId: string): boolean => {
    const view = currentProjectsView()
    if (!view.rootBookmarks) {
      const bookmarks = new Set<string | undefined>()
      for (const project of view.projects)
        for (const repo of project.repos ?? []) bookmarks.add(repo.rootBookmarkId)
      view.rootBookmarks = bookmarks
    }
    return view.rootBookmarks.has(rootBookmarkId)
  }
  const repoBindingsByRepoId = (): Map<string, ProjectRepoBindingView[]> => {
    const view = currentProjectsView()
    if (!view.repoBindings) {
      const map = new Map<string, ProjectRepoBindingView[]>()
      for (const project of view.projects)
        for (const repo of project.repos ?? []) {
          if (repo.layout !== undefined) continue
          const entry: ProjectRepoBindingView = {
            repoId: repo.repoId,
            rootBookmarkId: repo.rootBookmarkId,
            canonicalRoot: repo.canonicalRoot,
            projectId: project.projectId,
          }
          const list = map.get(repo.repoId)
          if (list) list.push(entry)
          else map.set(repo.repoId, [entry])
        }
      view.repoBindings = map
    }
    return view.repoBindings
  }

  let archivedAtView:
    | { records: AuthorityRecord['archiveRecords']; map: Map<string, string> }
    | undefined
  const archivedAtMap = (): Map<string, string> => {
    if (archivedAtView?.records !== record.archiveRecords) {
      const map = new Map<string, string>()
      for (const archive of record.archiveRecords)
        if (archive.state === 'archived') map.set(archive.runtimeSessionId, archive.archivedAt)
      archivedAtView = { records: record.archiveRecords, map }
    }
    return archivedAtView.map
  }

  const sessionEntryById = (id: string): AnyRuntimeSession | undefined => {
    if (persistedSessions.size === record.sessions.length) return persistedSessions.get(id)
    return record.sessions.find((entry) => entry.id === id)
  }

  /** Writes only what changed since the last write: the sessions replaced or removed, and the
   *  authority row when any of its other parts was replaced. `next` defaults to the record. A
   *  refused write puts the record back to what the store holds, so a change reported as failed
   *  can be tried again and never reaches the store with a later one. */
  const save = (next: AuthorityRecord = record) => {
    const upserts: { id: string; value: AnyRuntimeSession }[] = []
    let removes: string[] = []
    if (
      next.sessions !== persistedSessionsSource ||
      persistedSessions.size !== next.sessions.length
    ) {
      const present = new Set<string>()
      for (const session of next.sessions) {
        present.add(session.id)
        if (persistedSessions.get(session.id) !== session)
          upserts.push({ id: session.id, value: session })
      }
      removes = [...persistedSessions.keys()].filter((id) => !present.has(id))
    }
    const writeRow = rowChanged(next)
    if (!writeRow && upserts.length === 0 && removes.length === 0) return
    try {
      store.commit({ ...(writeRow ? { records: [rowOf(next)] } : {}), upserts, removes })
    } catch (error) {
      // A caller replaces the record, then saves it. The change it was told failed must not stay
      // in memory, where every list would show it and the next save would write it.
      if (next === record) record = persistedRow ?? emptyRecord()
      throw error
    }
    remember(next)
  }

  /** The wire record for one binding: `id` is the cloud project id. */
  const toProject = (binding: ProjectBinding): Project => {
    const { projectId, ...rest } = binding
    return { id: projectId, scope: input.scope, ...rest }
  }
  const findBinding = (projectId: string): ProjectBinding => {
    const binding = projectsById().get(projectId)
    if (!binding) throw new DevAuthorityError('not_found', `project ${projectId} is unknown`)
    return binding
  }
  const requireExpectedVersion = (binding: ProjectBinding, expectedVersion: number) => {
    if (binding.version !== expectedVersion)
      throw new DevAuthorityError(
        'stale_version',
        `project ${binding.projectId} moved on: version ${binding.version}`,
        binding.version
      )
  }
  /** Bindings are keyed by the client-supplied cloud project id: a second
   * binding for the same id is an identity collision, never a silent merge. */
  const requireUnboundProjectId = (projectId: string) => {
    if (!UUID_PATTERN.test(projectId))
      throw new DevAuthorityError('identity_mismatch', 'project id must be a lowercase UUID')
    if (projectsById().has(projectId))
      throw new DevAuthorityError(
        'identity_mismatch',
        `cloud project ${projectId} already has a local binding`
      )
  }
  const replaceBinding = (next: ProjectBinding) => {
    record = {
      ...record,
      projects: record.projects.map((entry) => (entry.projectId === next.projectId ? next : entry)),
    }
  }
  /** Sessions that still reference execution block archive and unbind. */
  const liveSessionCount = (projectId: string) => {
    let count = 0
    for (const session of record.sessions)
      if (
        session.kind !== 'control_plane_remote' &&
        session.projectId === projectId &&
        !session.archived &&
        LIVE_SESSION_STATES.has(session.lifecycle)
      )
        count += 1
    return count
  }

  const findSession = (id: string): LocalRuntimeSession => {
    if (isPiRuntimeSessionId(id))
      throw devError('capability_unavailable', 'Pi sessions are read-only here')
    const session = sessionEntryById(id)
    if (!session || session.kind === 'control_plane_remote')
      throw new DevAuthorityError('not_found', `local runtime session ${id} is unknown`)
    return session as LocalRuntimeSession
  }

  const requirePiSessions = (): PiSessionResolver => {
    if (!input.piSessions)
      throw new DevAuthorityError('unavailable', 'Pi sessions are not available on this host')
    return input.piSessions
  }

  /**
   * Archive and rename are navigation metadata: they never touch a terminal, a harness or input
   * ownership. A launch or an input transfer bumps the session generation on the host without the
   * person's list hearing of it at once, so a close bound to the generation the list last read was
   * refused ("is owned by generation 2") and the session could not be closed. Any generation this
   * session has had names it, so one at or below the current generation is accepted; a generation
   * the session never reached is still refused.
   */
  function requireNavigationGeneration(session: LocalRuntimeSession, expected: number): void {
    if (Number.isSafeInteger(expected) && expected >= 1 && expected <= session.generation) return
    throw new DevAuthorityError(
      'stale_generation',
      `runtime session ${session.id} is owned by generation ${session.generation}`,
      session.version
    )
  }

  function publishSession(session: AnyRuntimeSession, kind: string): void {
    input.publish?.('dev.session.updated', {
      kind,
      runtimeSessionId: session.id,
      scope: session.scope,
      generation: session.generation,
      version: session.version,
      archived: session.archived,
      lifecycle: session.lifecycle,
      observedAt: new Date().toISOString(),
    })
  }

  /**
   * Deletes every archived local session that no agent was prompted in (`hasActivity: false`),
   * the way `dev.session.delete` does: the session, its create journal entry and its archive
   * records go in one write. A session with an unknown record is kept.
   */
  function purgeEmptyArchived(): void {
    const empty = emptyArchivedEntries()
    if (empty.length === 0) return
    const ids = new Set(empty.map((entry) => entry.id))
    const next = {
      ...record,
      sessions: record.sessions.filter((entry) => !ids.has(entry.id)),
      sessionCreates: (record.sessionCreates ?? []).filter((entry) => !ids.has(entry.sessionId)),
      archiveRecords: record.archiveRecords.filter((entry) => !ids.has(entry.runtimeSessionId)),
    }
    try {
      save(next)
    } catch {
      // A refused write leaves them archived; the list still answers, and the next load retries.
      return
    }
    record = next
    for (const session of empty)
      publishSession({ ...session, version: session.version + 1 }, 'session.deleted')
  }

  function publishProject(project: Project, kind: string): void {
    input.publish?.('dev.project.updated', {
      kind,
      projectId: project.id,
      scope: project.scope,
      version: project.version,
      lifecycle: project.lifecycle,
      observedAt: new Date().toISOString(),
    })
  }

  /**
   * Refuses a folder no session could start in: the repository registry proves a repository by its
   * own `.git` folder, so a linked worktree or submodule (a `.git` file) and a bare repository
   * would bind a project that never gets a checkout.
   */
  function requireOwnRepositoryOrFolder(canonicalRoot: string): void {
    const dotGit = lstatSync(join(canonicalRoot, '.git'), { throwIfNoEntry: false })
    if (dotGit?.isDirectory()) return
    if (dotGit?.isFile())
      throw new WorktreeError(
        'not_git_repo',
        'that folder is a Git worktree or submodule. Add the main repository folder instead'
      )
    if (['HEAD', 'objects', 'refs'].every((name) => existsSync(join(canonicalRoot, name))))
      throw new WorktreeError(
        'not_git_repo',
        'that folder is a bare Git repository. Add a folder with its files checked out instead'
      )
  }

  /**
   * The one import path (#398): bind an authorized root bookmark to a cloud
   * project id in a single atomic snapshot write. Both import kinds — the
   * owner-authorized local root (`dev.project.import`) and the bounded clone
   * (`dev.project.clone`) — end here, so refusal semantics cannot drift.
   */
  function importAuthorizedRoot(
    projectId: string,
    rootBookmarkId: string,
    preferredRuntimeNodeId: string | undefined,
    canonicalRoot: string
  ): Project {
    // One canonical root is bound once: a second registration for the same
    // bookmark is an identity collision, not a silent duplicate.
    if (rootBookmarkIsBound(rootBookmarkId))
      throw new DevAuthorityError(
        'identity_mismatch',
        'a project is already bound to this authorized root'
      )
    const repoId = randomUUID()
    const created: ProjectBinding = {
      projectId,
      repoIds: [repoId],
      repos: [{ repoId, rootBookmarkId, canonicalRoot }],
      lifecycle: 'ready',
      version: 1,
      ...(preferredRuntimeNodeId !== undefined ? { preferredRuntimeNodeId } : {}),
    }
    record = { ...record, projects: [...record.projects, created] }
    save()
    const projected = toProject(created)
    notifyBound(projected)
    return projected
  }

  /**
   * Fire the auto-adopt notification once the binding is durable. The hook
   * is fire-and-forget: a synchronous failure must never fail or roll back
   * the import/creation that already committed.
   */
  function notifyBound(project: Project): void {
    try {
      const adopting = input.onProjectBound?.(project)
      if (adopting && typeof (adopting as Promise<unknown>).then === 'function')
        adoptions.set(project.id, adopting as Promise<unknown>)
    } catch {
      // Best-effort by contract; the binding stands.
    }
  }

  /** Adoptions a bound project's reply may still wait for, by project id. */
  const adoptions = new Map<string, Promise<unknown>>()
  /**
   * The reply for a project just bound, once its adoption settled or ADOPTION_WAIT_MS passed:
   * New session reads the project's checkout right after the add, and the checkout is listed
   * only once the repository is proven. Adoption never fails the reply.
   */
  function afterAdoption<T>(projectId: string, value: T): T | Promise<T> {
    const adopting = adoptions.get(projectId)
    adoptions.delete(projectId)
    if (!adopting) return value
    let timer: ReturnType<typeof setTimeout> | undefined
    return Promise.race([
      adopting.then(
        () => undefined,
        () => undefined
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ADOPTION_WAIT_MS)
      }),
    ]).then(() => {
      clearTimeout(timer)
      return value
    })
  }

  /** `dev.session.create` once any Sandbox capability check passed. */
  function createSession(command: DevCommand, sandbox: SandboxSessionStarter | undefined) {
    const body = command.body as {
      projectId: string
      repoId: string
      worktreeId: string
      taskId?: string
      agentProfileId?: string
      agentProfileVersion?: number
      harnessInstallationId?: string
      executionMode?: ExecutionMode
      access?: SessionAccess
    }
    if (body.executionMode !== undefined && !isExecutionMode(body.executionMode))
      throw devError('invalid_state', 'session create names an unknown execution mode')
    if (body.access !== undefined && !isSessionAccess(body.access))
      throw devError('invalid_state', 'session create names an unknown access')
    // A locked review (adea#452) is a Sandbox launch; a folder or worktree cannot be locked.
    const locked = body.access === 'locked_read_only'
    if (locked && (body.executionMode !== 'sandbox' || !sandbox))
      throw devError('unsupported_capability', LOCKED_REVIEW_UNAVAILABLE_HINTS.mode)
    const key = command.idempotencyKey
    if (key !== undefined && !/^[\x20-\x7e]{1,128}$/.test(key))
      throw devError('invalid_state', 'session create idempotency key is invalid')
    const keyHash = key === undefined ? undefined : sha256Text(key)
    const bodyHash =
      keyHash === undefined
        ? undefined
        : sha256Text(
            JSON.stringify({
              projectId: body.projectId,
              repoId: body.repoId,
              worktreeId: body.worktreeId,
              taskId: body.taskId,
              agentProfileId: body.agentProfileId,
              agentProfileVersion: body.agentProfileVersion,
              harnessInstallationId: body.harnessInstallationId,
              executionMode: body.executionMode,
              access: locked ? body.access : undefined,
            })
          )
    const retained = (record.sessionCreates ?? []).filter(
      (entry) => Date.now() - Date.parse(entry.createdAt) <= SESSION_CREATE_RETENTION_MS
    )
    const prior = retained.find((entry) => entry.keyHash === keyHash)
    if (prior) {
      if (prior.bodyHash !== bodyHash)
        throw devError('idempotency_conflict', 'session create key was used for another request')
      return findSession(prior.sessionId)
    }
    const project = findBinding(body.projectId)
    if (!project.repoIds.includes(body.repoId))
      throw new DevAuthorityError(
        'identity_mismatch',
        `repository ${body.repoId} is not bound to project ${project.projectId}`
      )
    if (command.resource !== undefined) {
      throw devError('identity_mismatch', 'dev.session.create carries no resource binding')
    }
    // The composition proves the referenced worktree is registered and
    // live on this node before any session record exists.
    const proven = input.validateSessionCreation?.({
      projectId: body.projectId,
      repoId: body.repoId,
      worktreeId: body.worktreeId,
    })
    // Where the session's folder is, recorded once: this runtime's own device and the worktree's
    // root. A session continued from another machine still knows where its files are.
    const folderPath = proven ? proven.folderPath : undefined
    // How it runs, recorded once and never changed (adea#325): the mode its checkout proves.
    // A requested mode must match that checkout; nothing is silently swapped for another mode.
    const executionMode = sessionCreateExecutionMode(
      body.executionMode,
      proven?.worktreeKind,
      sandbox !== undefined
    )
    const created: RuntimeSession = {
      id: randomUUID(),
      scope: input.scope,
      projectId: project.projectId,
      repoId: body.repoId,
      worktreeId: body.worktreeId,
      lifecycle: 'preparing',
      archived: false,
      // Nothing has happened in it yet; the first submitted line or agent turn sets it.
      hasActivity: false,
      projection: 'structured',
      generation: 1,
      version: 1,
      ...(body.taskId ? { taskId: body.taskId } : {}),
      ...(body.agentProfileId ? { agentProfileId: body.agentProfileId } : {}),
      ...(body.agentProfileVersion !== undefined
        ? { agentProfileVersion: body.agentProfileVersion }
        : {}),
      ...(body.harnessInstallationId ? { harnessInstallationId: body.harnessInstallationId } : {}),
      hostId: deviceFolderHostId(input.scope.runtimeNodeId),
      ...(folderPath ? { folderPath } : {}),
      ...(executionMode ? { executionMode } : {}),
      ...(locked ? { access: 'locked_read_only' as const } : {}),
    }
    record = {
      ...record,
      sessions: [...record.sessions, created],
      sessionCreates:
        keyHash === undefined
          ? retained
          : [
              ...retained,
              {
                keyHash,
                bodyHash: bodyHash!,
                sessionId: created.id,
                createdAt: new Date().toISOString(),
              },
            ],
    }
    save()
    publishSession(created, 'session.created')
    // The sandbox is made in the background; `dev.sandbox.status` follows it.
    if (created.executionMode === 'sandbox') sandbox?.start(created)
    return created
  }

  /** Sessions whose environment is being removed: each is deleted once and cannot be restored. */
  const deleting = new Map<string, Promise<RuntimeSession>>()

  /** Takes a deleted session off the register, with its create keys and archive records. */
  function forgetSession(session: RuntimeSession): RuntimeSession {
    const deleted = { ...session, version: session.version + 1 }
    record = {
      ...record,
      sessions: record.sessions.filter((entry) => entry.id !== session.id),
      sessionCreates: (record.sessionCreates ?? []).filter(
        (entry) => entry.sessionId !== session.id
      ),
      archiveRecords: record.archiveRecords.filter(
        (entry) => entry.runtimeSessionId !== session.id
      ),
    }
    save()
    publishSession(deleted, 'session.deleted')
    return deleted
  }

  const providers: Partial<Record<DevOperation, DevCommandHandler>> = {
    'dev.project.list': (command) => {
      requireScope(command, input.scope)
      const request = command.body as { cursor?: string; limit?: number }
      if (request.cursor === undefined && request.limit === undefined)
        return page(record.projects.map(toProject))
      const body = devOperationDecoders['dev.project.list'].request(request)
      const cursor = body.cursor as string | undefined
      const limit = body.limit as number | undefined
      const selected = projectPage(record.projects, (binding) => binding.projectId, cursor, limit)
      return page(selected.items.map(toProject), selected.nextCursor)
    },
    'dev.project.get': (command) => {
      requireScope(command, input.scope)
      const projectId = (command.body as { projectId: string }).projectId
      return toProject(findBinding(projectId))
    },
    'dev.project.import': (command) => {
      requireScope(command, input.scope)
      const body = devOperationDecoders['dev.project.import'].request(command.body)
      const projectId = body.projectId as string
      requireUnboundProjectId(projectId)
      // The canonical root never comes from the command: the composition
      // resolves the authorized bookmark fail-closed (unknown, revoked,
      // drifted, or replaced roots throw before this record is touched).
      if (!input.resolveImportRoot) {
        throw new DevAuthorityError(
          'not_found',
          'no authorized root authority is available for project import'
        )
      }
      const root = input.resolveImportRoot(body.rootBookmarkId as string)
      requireOwnRepositoryOrFolder(root.canonicalRoot)
      return afterAdoption(
        projectId,
        importAuthorizedRoot(
          projectId,
          body.rootBookmarkId as string,
          body.preferredRuntimeNodeId as string | undefined,
          root.canonicalRoot
        )
      )
    },
    'dev.project.clone': async (command) => {
      requireScope(command, input.scope)
      // Top-level clone names its target in the body; no envelope resource.
      if (command.resource !== undefined)
        throw new DevAuthorityError(
          'identity_mismatch',
          'dev.project.clone carries no resource binding'
        )
      const body = devOperationDecoders['dev.project.clone'].request(command.body)
      const projectId = body.projectId as string
      // An already-bound cloud project refuses before any clone runs.
      requireUnboundProjectId(projectId)
      // The remote arrives redacted into parts (never a raw URL body): the
      // provider reconstructs the URL from trusted components. The owner's
      // approve action over the scope-bound channel is the authorization for
      // both the destination root and the clone itself.
      const remote = body.remote as CloneRemoteInput
      const credentialRefId = body.credentialRefId as string | undefined
      const defaultBaseRef = body.defaultBaseRef as string | undefined
      const destinationBookmarkId = body.destinationBookmarkId as string | undefined
      // `managed` (remote-only project): a hidden bare clone in owner-only
      // app data with no primary checkout. It never uses a user path.
      if (body.mode === 'managed') {
        if (destinationBookmarkId !== undefined)
          throw new DevAuthorityError(
            'invalid_state',
            'a managed clone lives in app data and takes no destination bookmark'
          )
        if (!input.managedClone)
          throw new DevAuthorityError('unavailable', 'no managed clone authority is available')
        return input.managedClone({
          projectId,
          remote,
          ...(credentialRefId !== undefined ? { credentialRefId } : {}),
          ...(defaultBaseRef !== undefined ? { defaultBaseRef } : {}),
        })
      }
      // `checkout` (the default, #1061): a working copy inside an authorized
      // destination bookmark, imported through the shared import path.
      if (destinationBookmarkId === undefined)
        throw new DevAuthorityError(
          'invalid_state',
          'a checkout clone requires an authorized destination bookmark'
        )
      if (defaultBaseRef !== undefined)
        throw new DevAuthorityError(
          'invalid_state',
          'defaultBaseRef applies to managed clones; a checkout clone uses its own HEAD'
        )
      if (credentialRefId !== undefined) {
        // Private-remote clones need vault credential wiring that no slice
        // has shipped; refuse typed instead of attempting an unauthenticated
        // clone against a private host.
        throw new DevAuthorityError(
          'unavailable',
          'credential-backed clone sources are not wired yet; use a publicly readable remote'
        )
      }
      if (!input.resolveImportRoot) {
        throw new DevAuthorityError(
          'not_found',
          'no authorized root authority is available for project clone'
        )
      }
      const destination = input.resolveImportRoot(destinationBookmarkId)
      const cloneUrl = buildCloneUrl(remote)
      // The shared transport policy: https/ssh only (`file://` only behind
      // the test flag), every other transport refused by git itself.
      const protocol = admitCloneRemote(cloneUrl, {
        allowLocalRemotes: input.allowLocalCloneRemotes === true,
      })
      const targetDir = join(destination.canonicalRoot, 'clones', remote.repository)
      if (existsSync(targetDir)) {
        throw new DevAuthorityError(
          'invalid_state',
          `the clone destination already exists: ${targetDir}`
        )
      }
      const runClone =
        input.runClone ??
        ((args: { argv: readonly string[]; cwd: string }) =>
          runGit(args.argv.slice(1), {
            cwd: args.cwd,
            timeoutMs: GIT_CLONE_TIMEOUT_MS,
            // Nothing may prompt: batch-mode SSH and no askpass/terminal prompt.
            env: nonInteractiveTransportEnv(),
          }))
      // `--depth 1`: the import kind provisions a working copy, not history.
      const argv = [
        'git',
        ...transportArgs(protocol),
        'clone',
        '--depth',
        '1',
        '--',
        cloneUrl,
        targetDir,
      ] as const
      let result: { exitCode: number; stderr?: string }
      try {
        result = await runClone({ argv, cwd: destination.canonicalRoot })
      } catch (error) {
        // The runner reaps a killed child before rejecting. A partial
        // checkout left in the user's authorized root is never deleted by
        // Adea: it is reported, typed, for the owner to inspect.
        if (error instanceof GitChildKilledError && existsSync(targetDir))
          throw new WorktreeError(
            'cleanup_partial',
            `the clone was stopped (${error.code}) and left a partial checkout at ${targetDir}`
          )
        throw error
      }
      if (result.exitCode !== 0) {
        const message = `git clone exited ${result.exitCode} for the authorized destination`
        // A runner that reports stderr gets the shared typed classification
        // (auth/host-key/not-found); a bare exit code stays `spawn_failed`.
        if (result.stderr !== undefined)
          throw new WorktreeError(classifyTransport(result.stderr), message)
        throw new DevAuthorityError('spawn_failed', message)
      }
      if (!input.authorizeRoot) {
        throw new DevAuthorityError(
          'unavailable',
          'no bookmark authority is available to bind the cloned root'
        )
      }
      // The bookmark label is the repository name: the register stores no
      // project names (the cloud project record owns it).
      const minted = input.authorizeRoot(targetDir, remote.repository)
      // Re-check after the await: a concurrent bind of the same cloud
      // project id must not produce a second binding.
      requireUnboundProjectId(projectId)
      return afterAdoption(
        projectId,
        importAuthorizedRoot(projectId, minted.id, undefined, targetDir)
      )
    },
    'dev.project.createNew': async (command) => {
      requireScope(command, input.scope)
      if (command.resource !== undefined)
        throw new DevAuthorityError(
          'identity_mismatch',
          'dev.project.createNew carries no resource binding'
        )
      const body = devOperationDecoders['dev.project.createNew'].request(command.body)
      const projectId = body.projectId as string
      requireUnboundProjectId(projectId)
      if (!input.createNewProjectFolder || !input.authorizeRoot || !input.resolveImportRoot)
        throw new DevAuthorityError('unavailable', 'no project folder authority is available')
      // The host picks and creates the folder; the command names only the project.
      const folder = await input.createNewProjectFolder(body.name as string)
      try {
        // Session worktrees live under an authorized folder above the repository, so the
        // projects folder is authorized along with the new repository.
        input.authorizeRoot(folder.projectsRoot, basename(folder.projectsRoot))
        const minted = input.authorizeRoot(folder.workspaceRoot, basename(folder.workspaceRoot))
        // Re-check after the await: a concurrent bind of the same project id must not win twice.
        requireUnboundProjectId(projectId)
        const root = input.resolveImportRoot(minted.id)
        const project = importAuthorizedRoot(projectId, minted.id, undefined, root.canonicalRoot)
        return await afterAdoption(projectId, {
          project,
          workspaceRoot: root.canonicalRoot,
          ...(folder.commitError !== undefined ? { commitError: folder.commitError } : {}),
        })
      } catch (error) {
        folder.discard()
        throw error
      }
    },
    'dev.project.create': (command) => {
      requireScope(command, input.scope)
      const body = devOperationDecoders['dev.project.create'].request(command.body)
      const projectId = body.projectId as string
      requireUnboundProjectId(projectId)
      const created: ProjectBinding = {
        projectId,
        repoIds: [...(body.repoIds as string[])],
        lifecycle: 'ready',
        version: 1,
        ...(body.preferredRuntimeNodeId !== undefined
          ? { preferredRuntimeNodeId: body.preferredRuntimeNodeId as string }
          : {}),
        ...(body.defaultBaseRef !== undefined
          ? { defaultBaseRef: body.defaultBaseRef as string }
          : {}),
        ...(body.bootstrapWorkflowId !== undefined
          ? { bootstrapWorkflowId: body.bootstrapWorkflowId as string }
          : {}),
        ...(body.defaultHarnessId !== undefined
          ? { defaultHarnessId: body.defaultHarnessId as string }
          : {}),
      }
      record = { ...record, projects: [...record.projects, created] }
      save()
      const projected = toProject(created)
      notifyBound(projected)
      return projected
    },
    'dev.project.update': (command) => {
      requireScope(command, input.scope)
      const body = devOperationDecoders['dev.project.update'].request(command.body)
      const projectId = body.projectId as string
      const patch = body.patch as {
        preferredRuntimeNodeId?: string
        defaultBaseRef?: string
        bootstrapWorkflowId?: string
        defaultHarnessId?: string
        executionMode?: ExecutionMode | null
      }
      requireProjectResource(command, projectId)
      const project = findBinding(projectId)
      requireExpectedVersion(project, body.expectedVersion as number)
      if (project.lifecycle === 'archived')
        throw new DevAuthorityError(
          'invalid_state',
          `project ${project.projectId} is archived; unarchive it before editing`
        )
      const next: ProjectBinding = withExecutionMode(project, patch.executionMode, {
        ...(patch.preferredRuntimeNodeId !== undefined
          ? { preferredRuntimeNodeId: patch.preferredRuntimeNodeId }
          : {}),
        ...(patch.defaultBaseRef !== undefined ? { defaultBaseRef: patch.defaultBaseRef } : {}),
        ...(patch.bootstrapWorkflowId !== undefined
          ? { bootstrapWorkflowId: patch.bootstrapWorkflowId }
          : {}),
        ...(patch.defaultHarnessId !== undefined
          ? { defaultHarnessId: patch.defaultHarnessId }
          : {}),
        version: project.version + 1,
      })
      replaceBinding(next)
      save()
      const projected = toProject(next)
      publishProject(projected, 'project.updated')
      // A project switched to Sandbox gets its warm sandbox now, before its first session.
      if (patch.executionMode === 'sandbox') input.sandbox?.()?.prewarm?.(projectId)
      return projected
    },
    'dev.project.archive': (command) => {
      requireScope(command, input.scope)
      const body = devOperationDecoders['dev.project.archive'].request(command.body)
      const projectId = body.projectId as string
      const archived = body.archived as boolean
      requireProjectResource(command, projectId)
      const project = findBinding(projectId)
      requireExpectedVersion(project, body.expectedVersion as number)
      if (archived === (project.lifecycle === 'archived'))
        throw new DevAuthorityError(
          'invalid_state',
          `project ${project.projectId} is ${archived ? 'already archived' : 'not archived'}`
        )
      if (archived) {
        // Archive is navigation metadata only — it never stops or deletes —
        // so it refuses while any session on the project is still live.
        const live = liveSessionCount(project.projectId)
        if (live > 0)
          throw new DevAuthorityError(
            'invalid_state',
            `project ${project.projectId} still has ${live} live session(s); archive them first`
          )
      }
      const next: ProjectBinding = {
        ...project,
        lifecycle: archived ? 'archived' : 'ready',
        version: project.version + 1,
      }
      replaceBinding(next)
      save()
      const projected = toProject(next)
      publishProject(projected, archived ? 'project.archived' : 'project.unarchived')
      return projected
    },
    'dev.project.unbind': (command) => {
      requireScope(command, input.scope)
      const body = devOperationDecoders['dev.project.unbind'].request(command.body)
      const projectId = body.projectId as string
      requireProjectResource(command, projectId)
      const project = findBinding(projectId)
      requireExpectedVersion(project, body.expectedVersion as number)
      // Unbinding removes the local binding record and revokes the folder
      // access no remaining project uses, then ends the project's terminals
      // (releaseProjectRoots); it never touches repository files and, like
      // archive, it refuses while any session on the project is still live.
      const refuseLive = () => {
        const live = liveSessionCount(project.projectId)
        if (live > 0)
          throw new DevAuthorityError(
            'invalid_state',
            `project ${project.projectId} still has ${live} live session(s); archive them first`
          )
      }
      refuseLive()
      const removeBinding = (effect?: {
        commit(): void
        rollback(): void
      }): Project | Promise<Project> => {
        const rootsOf = (entry: ProjectBinding): ProjectRootRefs => ({
          projectId: entry.projectId,
          repoIds: entry.repoIds,
          rootBookmarkIds: (entry.repos ?? []).flatMap((repo) =>
            repo.layout === undefined ? [repo.rootBookmarkId] : []
          ),
        })
        let afterRemoved: void | (() => Promise<void>) = undefined
        if (input.releaseProjectRoots) {
          try {
            afterRemoved = input.releaseProjectRoots({
              removed: rootsOf(project),
              remaining: record.projects
                .filter((entry) => entry.projectId !== projectId)
                .map(rootsOf),
            })
          } catch (error) {
            effect?.rollback()
            throw error
          }
        }
        const previous = record
        record = {
          ...record,
          projects: record.projects.filter((entry) => entry.projectId !== projectId),
        }
        try {
          save()
        } catch (error) {
          record = previous
          effect?.rollback()
          throw error
        }
        effect?.commit()
        const projected = toProject(project)
        publishProject(projected, 'project.unbound')
        // The project's processes go only once it is gone for good; a failure there never
        // brings the binding back.
        return afterRemoved
          ? afterRemoved().then(
              () => projected,
              () => projected
            )
          : projected
      }
      // A remote-only project owns a managed bare clone: its deletion is
      // proven and quarantined before the binding goes (and refuses while any
      // of its worktrees is still live). Ordinary bindings never touch files.
      if (project.repos?.some((repo) => repo.layout === 'bare_managed') !== true)
        return removeBinding()
      const managedUnbind = input.managedUnbind
      if (!managedUnbind)
        throw new DevAuthorityError(
          'invalid_state',
          'no managed clone authority is available to unbind a remote-only project'
        )
      return managedUnbind(toProject(project)).then((effect) => {
        // The hook awaited: the binding must still be exactly the one proven,
        // and no session may have gone live meanwhile.
        const current = projectsById().get(projectId)
        try {
          if (current !== project)
            throw new DevAuthorityError(
              'stale_version',
              `project ${projectId} moved on during unbind`,
              current?.version
            )
          refuseLive()
        } catch (error) {
          effect?.rollback()
          throw error
        }
        return removeBinding(effect)
      })
    },
    'dev.session.create': (command) => {
      requireScope(command, input.scope)
      // Sandbox (adea#329): the provider's capability decides before anything is recorded, and a
      // refusal carries its state; nothing is created in another mode instead.
      const sandbox = input.sandbox?.()
      const body = command.body as { executionMode?: unknown; access?: unknown }
      if (body.executionMode === 'sandbox' && sandbox)
        return sandbox
          .assertReady(body.access === 'locked_read_only' ? 'locked_read_only' : undefined)
          .then(() => createSession(command, sandbox))
      return createSession(command, undefined)
    },
    'dev.session.list': (command) => {
      requireScope(command, input.scope)
      const body = command.body as {
        runtimeSessionId?: string
        projectId?: string
        worktreeId?: string
        archived?: boolean
        cursor?: string
        limit?: number
      }
      const limit = body.limit ?? 200
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 500 ||
        (body.cursor !== undefined &&
          (typeof body.cursor !== 'string' || body.cursor.length === 0 || body.cursor.length > 512))
      ) {
        throw new DevAuthorityError('invalid_state', 'session list pagination is invalid')
      }
      // A Pi session belongs to the workspace, not a project: it is listed only when named.
      if (body.runtimeSessionId !== undefined && isPiRuntimeSessionId(body.runtimeSessionId)) {
        if (body.projectId !== undefined || body.worktreeId !== undefined || body.archived === true)
          return page([])
        if (body.cursor !== undefined && body.cursor >= body.runtimeSessionId) return page([])
        return requirePiSessions()
          .get(body.runtimeSessionId)
          .then((session) => page(session ? [session] : []))
      }
      // The archive list holds only sessions an agent was prompted in: an empty one archived by
      // any path (a project's Archive all, a close whose delete did not land) is cleared first.
      if (body.archived !== false) purgeEmptyArchived()
      const matches = (entry: LocalRuntimeSession) =>
        (body.runtimeSessionId === undefined || entry.id === body.runtimeSessionId) &&
        (body.projectId === undefined || entry.projectId === body.projectId) &&
        (body.worktreeId === undefined || entry.worktreeId === body.worktreeId) &&
        (body.archived === undefined || entry.archived === body.archived)
      const cursor = body.cursor
      let items: LocalRuntimeSession[]
      let nextCursor: string | undefined
      const uniqueSessions = persistedSessions.size === record.sessions.length
      if (body.runtimeSessionId !== undefined && uniqueSessions) {
        const entry = sessionEntryById(body.runtimeSessionId)
        const local =
          entry && entry.kind !== 'control_plane_remote'
            ? (entry as LocalRuntimeSession)
            : undefined
        items =
          local && matches(local) && (cursor === undefined || local.id > cursor) ? [local] : []
      } else {
        let source: readonly LocalRuntimeSession[]
        if (body.projectId !== undefined) {
          source = sessionMapByField('projectId').get(body.projectId) ?? []
        } else if (body.worktreeId !== undefined) {
          source = sessionMapByField('worktreeId').get(body.worktreeId) ?? []
        } else if (body.archived === true) {
          source = sortedEntriesByArchive(true)
        } else if (body.archived === false) {
          source = sortedEntriesByArchive(false)
        } else {
          source = sortedLocalEntries()
        }
        let start = 0
        if (cursor !== undefined) {
          let low = 0
          let high = source.length
          while (low < high) {
            const middle = (low + high) >>> 1
            if (source[middle]!.id > cursor) high = middle
            else low = middle + 1
          }
          start = low
        }
        items = []
        let hasMore = false
        for (let index = start; index < source.length; index += 1) {
          const entry = source[index]!
          if (!matches(entry)) continue
          if (items.length < limit) items.push(entry)
          else {
            hasMore = true
            break
          }
        }
        nextCursor = hasMore ? items.at(-1)?.id : undefined
      }
      // An archived session carries when it was archived, from its latest archive record, so
      // Settings › Archived sessions can date and sort it.
      let archivedAt: Map<string, string> | undefined
      return page(
        items.map((entry) => {
          const at = entry.archived ? (archivedAt ??= archivedAtMap()).get(entry.id) : undefined
          const branch = input.sessionBranch?.(entry)
          return at || branch
            ? { ...entry, ...(at ? { archivedAt: at } : {}), ...(branch ? { branch } : {}) }
            : entry
        }),
        nextCursor
      )
    },
    'dev.session.get': (command) => {
      requireScope(command, input.scope)
      const runtimeSessionId = (command.body as { runtimeSessionId: string }).runtimeSessionId
      if (isPiRuntimeSessionId(runtimeSessionId))
        return requirePiSessions()
          .get(runtimeSessionId)
          .then((session) => {
            if (!session) throw new DevAuthorityError('not_found', 'Pi session not found')
            return session
          })
      const session = findSession(runtimeSessionId)
      if ((command.body as { includeWork?: boolean }).includeWork !== true) return session
      const reading = input.readSessionWork?.(session)
      if (!reading) return session
      return reading.then(
        (work) => ({ ...session, work }),
        () => ({ ...session, work: { state: 'unknown' } as const })
      )
    },
    'dev.session.archive': (command) => {
      requireScope(command, input.scope)
      const body = command.body as {
        runtimeSessionId: string
        expectedGeneration: number
        reason?: string
      }
      const session = findSession(body.runtimeSessionId)
      requireNavigationGeneration(session, body.expectedGeneration)
      if (session.archived)
        throw new DevAuthorityError(
          'invalid_state',
          `runtime session ${session.id} is already archived`
        )
      const next = { ...session, archived: true, version: session.version + 1 }
      const archived = archiveRecord(next, input.scope, 'archived', body.reason)
      // One atomic write commits the session flip and its durable record.
      record = {
        ...record,
        sessions: record.sessions.map((entry) => (entry.id === session.id ? next : entry)),
        archiveRecords: [...record.archiveRecords, archived],
      }
      save()
      publishSession(next, 'session.archived')
      const release = input.releaseSessionTerminals
      return release
        ? release(session.id).then(
            () => archived,
            () => archived
          )
        : archived
    },
    // Session groups (adea#397): navigation metadata beside the sessions. A put or delete never
    // touches a member session; a member that is gone or on a machine not reachable stays listed.
    'dev.sessionGroup.list': (command) => {
      requireScope(command, input.scope)
      devOperationDecoders['dev.sessionGroup.list'].request(command.body)
      return page(orderedSessionGroups(record.sessionGroups ?? []))
    },
    'dev.sessionGroup.put': (command) => {
      requireScope(command, input.scope)
      const body = devOperationDecoders['dev.sessionGroup.put'].request(
        command.body
      ) as unknown as SessionGroupPut
      const { groups, group } = putSessionGroup(
        record.sessionGroups ?? [],
        body,
        new Date().toISOString(),
        randomUUID
      )
      record = { ...record, sessionGroups: groups }
      save()
      return group
    },
    'dev.sessionGroup.delete': (command) => {
      requireScope(command, input.scope)
      const body = devOperationDecoders['dev.sessionGroup.delete'].request(command.body)
      const { groups, group } = deleteSessionGroup(
        record.sessionGroups ?? [],
        body.groupId as string,
        body.expectedVersion as number
      )
      record = { ...record, sessionGroups: groups }
      save()
      return group
    },
    'dev.session.rename': (command) => {
      requireScope(command, input.scope)
      const body = devOperationDecoders['dev.session.rename'].request(command.body)
      const session = findSession(body.runtimeSessionId as string)
      requireNavigationGeneration(session, body.expectedGeneration as number)
      // The name is navigation metadata, like the archive flag: it never touches the terminal,
      // the harness or the worktree, so an archived session can be renamed too.
      const displayName = (body.displayName as string).replace(/\s+/g, ' ').trim()
      if (!displayName)
        throw new DevAuthorityError('invalid_state', 'a session name cannot be blank')
      if (session.displayName === displayName) return session
      const next = { ...session, displayName, version: session.version + 1 }
      record = {
        ...record,
        sessions: record.sessions.map((entry) => (entry.id === session.id ? next : entry)),
      }
      save()
      publishSession(next, 'session.renamed')
      return next
    },
    'dev.session.unarchive': (command) => {
      requireScope(command, input.scope)
      const body = command.body as { runtimeSessionId: string; expectedGeneration: number }
      const session = findSession(body.runtimeSessionId)
      if (session.generation !== body.expectedGeneration)
        throw new DevAuthorityError(
          'stale_generation',
          `runtime session ${session.id} is owned by generation ${session.generation}`,
          session.version
        )
      if (!session.archived)
        throw new DevAuthorityError(
          'invalid_state',
          `runtime session ${session.id} is not archived`
        )
      if (deleting.has(session.id))
        throw new DevAuthorityError('invalid_state', 'this session is being deleted')
      // No list shows a session without its project, so taking it off the archive would lose it.
      if (!projectsById().has(session.projectId))
        throw new DevAuthorityError(
          'invalid_state',
          'This session’s project was removed, so it can’t be opened again.'
        )
      const next = { ...session, archived: false, version: session.version + 1 }
      const restored = archiveRecord(next, input.scope, 'restored')
      record = {
        ...record,
        sessions: record.sessions.map((entry) => (entry.id === session.id ? next : entry)),
        archiveRecords: [...record.archiveRecords, restored],
      }
      save()
      publishSession(next, 'session.unarchived')
      const restoring = input.restoreSessionEnvironment?.(next)
      return restoring
        ? restoring.then(
            () => restored,
            () => restored
          )
        : restored
    },
    'dev.session.delete': (command) => {
      requireScope(command, input.scope)
      const body = devOperationDecoders['dev.session.delete'].request(command.body)
      const session = findSession(body.runtimeSessionId as string)
      if (session.generation !== (body.expectedGeneration as number))
        throw new DevAuthorityError(
          'stale_generation',
          `runtime session ${session.id} is owned by generation ${session.generation}`,
          session.version
        )
      // Only an archived session can go: archiving ended its terminals and harness runs, and the
      // archive shelf is where a person chose to clear it.
      if (!session.archived)
        throw new DevAuthorityError(
          'invalid_state',
          `archive runtime session ${session.id} before deleting it`
        )
      const underway = deleting.get(session.id)
      if (underway) return underway
      const removing = input.removeSessionEnvironment?.(session)
      if (!removing) return forgetSession(session)
      const deleted = removing.then(
        () => forgetSession(session),
        (error: unknown) => {
          const reason = error instanceof Error ? error.message : (error as DevError)?.message
          throw devError(
            'invalid_state',
            `the session ${session.executionMode === 'sandbox' ? 'sandbox' : 'worktree'} could not be removed: ${reason ?? 'unknown failure'}`
          )
        }
      )
      const settled = deleted.finally(() => deleting.delete(session.id))
      deleting.set(session.id, settled)
      return settled
    },
    'dev.session.transferInput': (command) => {
      requireScope(command, input.scope)
      const body = devOperationDecoders['dev.session.transferInput'].request(command.body)
      if (isPiRuntimeSessionId(body.runtimeSessionId as string))
        throw devError('capability_unavailable', 'Pi sessions do not accept local input')
      const session = sessionEntryById(body.runtimeSessionId as string)
      if (!session) throw devError('not_found', 'runtime session not found')
      if (session.kind === 'control_plane_remote')
        throw devError('capability_unavailable', 'remote sessions do not accept local input')
      requireSessionResource(command, session)
      if (session.generation !== (body.expectedGeneration as number)) {
        throw devError('stale_generation', 'runtime session generation conflict')
      }
      if (session.version !== (body.expectedOwnerVersion as number)) {
        throw devError('stale_version', 'input owner version conflict')
      }
      if (session.archived) {
        throw devError('invalid_state', 'an archived session grants no input ownership')
      }
      input.assertSessionInputAvailable?.(session.id)
      // Ownership transfer is the one input-authority operation: it bumps
      // the generation, so input granted under the old generation is inert.
      const next: RuntimeSession = {
        ...session,
        generation: session.generation + 1,
        version: session.version + 1,
        lifecycle: session.lifecycle === 'ready' ? 'active' : session.lifecycle,
      }
      record = {
        ...record,
        sessions: record.sessions.map((entry) => (entry.id === session.id ? next : entry)),
      }
      save()
      publishSession(next, 'session.input_transferred')
      return next
    },
  }
  const runtime: ProjectSessionRuntime = {
    providers,
    workspaceDeletionBlockers() {
      return liveBlockerIds().slice()
    },
    workspaceDeletionSessions: () => localSessionEntries().slice(),
    workspaceDeletionProjects: () => record.projects.map(toProject),
    archiveWorkspaceForDeletion(detachProjects = true) {
      if (liveBlockerIds().length > 0)
        throw new DevAuthorityError(
          'invalid_state',
          'stop or archive live sessions before deleting the workspace'
        )
      const toArchive = record.sessions.filter((entry) => !entry.archived)
      const sessions = record.sessions.map((entry) =>
        entry.archived ? entry : { ...entry, archived: true, version: entry.version + 1 }
      )
      const previous = record
      record = {
        ...record,
        projects: detachProjects ? [] : record.projects,
        sessions,
        sessionCreates: [],
        archiveRecords: [
          ...record.archiveRecords,
          ...toArchive
            .filter((entry): entry is LocalRuntimeSession => entry.kind !== 'control_plane_remote')
            .map((entry) =>
              archiveRecord(
                { ...entry, archived: true, version: entry.version + 1 },
                input.scope,
                'archived',
                'Workspace permanently deleted'
              )
            ),
        ],
      }
      try {
        save()
      } catch (error) {
        record = previous
        throw error
      }
      return toArchive.length
    },
    upsertProject(project) {
      if (!UUID_PATTERN.test(project.id))
        throw new DevAuthorityError('identity_mismatch', 'project id must be a lowercase UUID')
      // Scope, generation, and version checks run against the wire projection without copying it.
      if (!sameScope(project.scope, input.scope))
        throw new DevAuthorityError('unauthorized', 'record scope is not authorized')
      const stored = projectsById().get(project.id)
      if (stored) {
        const incomingGeneration = (project as { generation?: number }).generation
        const storedGeneration = (stored as { generation?: number }).generation
        if (incomingGeneration !== undefined && incomingGeneration < storedGeneration!)
          throw new DevAuthorityError(
            'stale_generation',
            `record ${project.id} is owned by generation ${storedGeneration}`,
            project.version
          )
        if (project.version <= stored.version)
          throw new DevAuthorityError(
            'stale_version',
            `record ${project.id} version ${project.version} does not advance ${stored.version}`,
            stored.version
          )
      }
      const binding: ProjectBinding = {
        projectId: project.id,
        repoIds: [...project.repoIds],
        ...(project.repos ? { repos: [...project.repos] } : {}),
        ...(project.preferredRuntimeNodeId !== undefined
          ? { preferredRuntimeNodeId: project.preferredRuntimeNodeId }
          : {}),
        ...(project.defaultBaseRef !== undefined ? { defaultBaseRef: project.defaultBaseRef } : {}),
        ...(project.bootstrapWorkflowId !== undefined
          ? { bootstrapWorkflowId: project.bootstrapWorkflowId }
          : {}),
        ...(project.defaultHarnessId !== undefined
          ? { defaultHarnessId: project.defaultHarnessId }
          : {}),
        ...(project.executionMode !== undefined ? { executionMode: project.executionMode } : {}),
        lifecycle: project.lifecycle,
        version: project.version,
      }
      record = {
        ...record,
        projects: stored
          ? record.projects.map((entry) => (entry.projectId === project.id ? binding : entry))
          : [...record.projects, binding],
      }
      save()
    },
    upsertSession(session, checkpointRestoreId) {
      if ((session as AnyRuntimeSession).kind === 'control_plane_remote')
        throw new DevAuthorityError(
          'unavailable',
          'remote sessions use the authenticated attach path'
        )
      const commits = record.checkpointRestoreCommits ?? []
      if (
        checkpointRestoreId !== undefined &&
        (!UUID_PATTERN.test(checkpointRestoreId) ||
          commits.some((entry) => entry.restoreId === checkpointRestoreId))
      )
        throw new DevAuthorityError(
          'invalid_state',
          'invalid or already committed checkpoint restore'
        )
      // Activity is one-way: a sibling authority writing back a copy it read before the session
      // had any never clears it.
      const stored = sessionEntryById(session.id)
      const kept =
        stored?.kind !== 'control_plane_remote' && stored?.hasActivity && !session.hasActivity
          ? { ...session, hasActivity: true }
          : session
      if (!sameScope(kept.scope, input.scope))
        throw new DevAuthorityError('unauthorized', 'record scope is not authorized')
      let sessions: AnyRuntimeSession[]
      if (stored) {
        if (kept.generation !== undefined && kept.generation < stored.generation!)
          throw new DevAuthorityError(
            'stale_generation',
            `record ${kept.id} is owned by generation ${stored.generation}`,
            kept.version
          )
        if (kept.version <= stored.version)
          throw new DevAuthorityError(
            'stale_version',
            `record ${kept.id} version ${kept.version} does not advance ${stored.version}`,
            stored.version
          )
        sessions = record.sessions.map((entry) => (entry.id === kept.id ? kept : entry))
      } else {
        sessions = [...record.sessions, kept]
      }
      const next = {
        ...record,
        sessions,
        ...(checkpointRestoreId !== undefined
          ? {
              checkpointRestoreCommits: [
                // The restore journal has marked the oldest by the time there are this many.
                ...commits.slice(-999),
                {
                  restoreId: checkpointRestoreId,
                  runtimeSessionId: session.id,
                  generation: session.generation,
                  version: session.version,
                },
              ],
            }
          : {}),
      }
      // Sibling authorities use getSession as canonical truth. A refused
      // durable write must not expose an uncommitted generation in that cache.
      save(next)
      record = next
    },
    getCheckpointRestoreCommit(restoreId) {
      return record.checkpointRestoreCommits?.find((entry) => entry.restoreId === restoreId)
    },
    getSession(runtimeSessionId) {
      const session = sessionEntryById(runtimeSessionId)
      return session?.kind === 'control_plane_remote' ? undefined : session
    },
    localSessions() {
      return localSessionEntries().slice()
    },
    markSessionActive(runtimeSessionId) {
      const session = sessionEntryById(runtimeSessionId)
      if (!session || session.kind === 'control_plane_remote' || session.hasActivity) return
      const next = {
        ...record,
        sessions: record.sessions.map((entry) =>
          entry.id === runtimeSessionId ? { ...session, hasActivity: true } : entry
        ),
      }
      save(next)
      record = next
    },
    getRemoteSession(runtimeSessionId) {
      const session = sessionEntryById(runtimeSessionId)
      // Durable storage is historical identity, not current owner authority.
      // Only attachRemoteSession performs fresh product and owner reads.
      return session?.kind === 'control_plane_remote'
        ? { ...session, lifecycle: 'disconnected' }
        : undefined
    },
    async attachRemoteSession(selector, reauthorize) {
      if (!input.readRemoteChild || !input.assertRemoteScopeCurrent)
        throw new DevAuthorityError('unavailable', 'remote owner verification is unavailable')
      if (
        !UUID_PATTERN.test(selector.intentId) ||
        !/^dlg_[0-9A-HJKMNP-TV-Z]{26}$/.test(selector.delegationId)
      )
        throw new DevAuthorityError('identity_mismatch', 'remote child selector is invalid')
      input.assertRemoteScopeCurrent()
      const first = await input.readRemoteChild({ ...selector })
      input.assertRemoteScopeCurrent()
      const second = await input.readRemoteChild({ ...selector })
      input.assertRemoteScopeCurrent()
      const assertChannelCurrent = await reauthorize?.()
      input.assertRemoteScopeCurrent()
      assertChannelCurrent?.()
      const keys = [
        'intentId',
        'delegationId',
        'childExecutionId',
        'childAttemptId',
        'runtimeConnectionId',
        'nativeSessionId',
        'ownerInstanceId',
      ] as const
      if (
        first.workspaceId !== input.scope.workspaceId ||
        second.workspaceId !== input.scope.workspaceId ||
        keys.some((key) => first.remote[key] !== second.remote[key]) ||
        first.remote.intentId !== selector.intentId ||
        first.remote.delegationId !== selector.delegationId
      )
        throw new DevAuthorityError('identity_mismatch', 'remote owner observation changed')
      const prior = record.sessions.find(
        (entry): entry is RemoteRuntimeSession =>
          entry.kind === 'control_plane_remote' &&
          entry.remote.intentId === selector.intentId &&
          entry.remote.delegationId === selector.delegationId
      )
      // The unread session may be this one, archived or with this owner already superseded.
      if (!prior && unreadable.size > 0)
        throw new DevAuthorityError('corrupt_state', 'a saved session could not be read')
      if (prior?.archived)
        throw new DevAuthorityError('invalid_state', 'archived remote session cannot attach')
      if (
        prior &&
        keys
          .filter((key) => key !== 'ownerInstanceId')
          .some((key) => prior.remote[key] !== second.remote[key])
      )
        throw new DevAuthorityError('identity_mismatch', 'remote child binding changed')
      if (prior && prior.remote.ownerInstanceId === second.remote.ownerInstanceId) return prior
      const history =
        prior && record.remoteOwnerHistory?.find((entry) => entry.sessionId === prior.id)
      if (history?.ownerInstanceIds.includes(second.remote.ownerInstanceId))
        throw new DevAuthorityError('stale_generation', 'remote owner incarnation was superseded')
      if (history && history.ownerInstanceIds.length >= 128)
        throw new DevAuthorityError('limit_exceeded', 'remote owner history capacity reached')
      if (
        !prior &&
        record.sessions.filter((entry) => entry.kind === 'control_plane_remote').length >= 1000
      )
        throw new DevAuthorityError('limit_exceeded', 'remote session capacity reached')
      const next: RemoteRuntimeSession = {
        kind: 'control_plane_remote',
        id: prior?.id ?? randomUUID(),
        scope: input.scope,
        lifecycle: 'active',
        archived: false,
        projection: 'remote_read_only',
        generation: (prior?.generation ?? 0) + 1,
        version: (prior?.version ?? 0) + 1,
        remote: structuredClone(second.remote),
      }
      try {
        decodeRuntimeSession(next)
      } catch {
        throw new DevAuthorityError('identity_mismatch', 'remote owner observation is malformed')
      }
      const updated = {
        ...record,
        ...(prior
          ? {
              remoteOwnerHistory: [
                ...(record.remoteOwnerHistory ?? []).filter(
                  (entry) => entry.sessionId !== prior.id
                ),
                {
                  sessionId: prior.id,
                  ownerInstanceIds: [
                    ...(history?.ownerInstanceIds ?? []),
                    prior.remote.ownerInstanceId,
                  ],
                },
              ],
            }
          : {}),
        sessions: prior
          ? record.sessions.map((entry) => (entry.id === prior.id ? next : entry))
          : [...record.sessions, next],
      }
      save(updated)
      record = updated
      publishSession(next, prior ? 'session.remote_reattached' : 'session.remote_attached')
      return next
    },
    findRepoBindings(repoId) {
      // Managed bare clones carry no bookmark and are never adopted through
      // a binding: `dev.project.clone` writes their registry record itself.
      const matches = repoBindingsByRepoId().get(repoId)
      return matches ? matches.map((entry) => ({ ...entry })) : []
    },
    assertUnboundProjectId: (projectId) => requireUnboundProjectId(projectId),
    bindManagedClone(bind) {
      requireUnboundProjectId(bind.projectId)
      const created: ProjectBinding = {
        projectId: bind.projectId,
        repoIds: [bind.repoId],
        repos: [{ repoId: bind.repoId, canonicalRoot: bind.canonicalRoot, layout: 'bare_managed' }],
        lifecycle: 'ready',
        version: 1,
        ...(bind.defaultBaseRef !== undefined ? { defaultBaseRef: bind.defaultBaseRef } : {}),
      }
      const previous = record
      record = { ...record, projects: [...record.projects, created] }
      try {
        save()
      } catch (error) {
        record = previous
        throw error
      }
      const projected = toProject(created)
      publishProject(projected, 'project.cloned')
      return projected
    },
    archiveRecords: () => [...record.archiveRecords],
    listProjects: () => record.projects.map(toProject),
    addLocalRepo(add) {
      if (!projectsById().has(add.projectId))
        return importAuthorizedRoot(add.projectId, add.rootBookmarkId, undefined, add.canonicalRoot)
      if (rootBookmarkIsBound(add.rootBookmarkId))
        throw new DevAuthorityError(
          'identity_mismatch',
          'a project is already bound to this authorized root'
        )
      const binding = findBinding(add.projectId)
      if (binding.lifecycle === 'archived')
        throw new DevAuthorityError('invalid_state', `project ${add.projectId} is archived`)
      const repoId = randomUUID()
      const next: ProjectBinding = {
        ...binding,
        repoIds: [...binding.repoIds, repoId],
        repos: [
          ...(binding.repos ?? []),
          { repoId, rootBookmarkId: add.rootBookmarkId, canonicalRoot: add.canonicalRoot },
        ],
        version: binding.version + 1,
      }
      const previous = record
      replaceBinding(next)
      try {
        save()
      } catch (error) {
        record = previous
        throw error
      }
      const projected = toProject(next)
      publishProject(projected, 'project.updated')
      // The new repository joins the registry as an imported one does.
      notifyBound(projected)
      return projected
    },
    removeLocalRepo(remove) {
      const binding = findBinding(remove.projectId)
      if (binding.lifecycle === 'archived')
        throw new DevAuthorityError('invalid_state', `project ${remove.projectId} is archived`)
      if (!binding.repoIds.includes(remove.repoId))
        throw new DevAuthorityError(
          'not_found',
          `repository ${remove.repoId} is not bound to project ${remove.projectId}`
        )
      if (binding.repoIds[0] === remove.repoId)
        throw new DevAuthorityError(
          'invalid_state',
          "the project's main folder leaves with the project"
        )
      if (
        record.sessions.some(
          (session) =>
            session.kind !== 'control_plane_remote' &&
            session.projectId === remove.projectId &&
            session.repoId === remove.repoId &&
            !session.archived
        )
      )
        throw new DevAuthorityError('invalid_state', 'archive the sessions in this folder first')
      const next: ProjectBinding = {
        ...binding,
        repoIds: binding.repoIds.filter((repoId) => repoId !== remove.repoId),
        ...(binding.repos
          ? { repos: binding.repos.filter((repo) => repo.repoId !== remove.repoId) }
          : {}),
        version: binding.version + 1,
      }
      remove.beforeRemove?.(
        record.projects.map((entry) => ({
          projectId: entry.projectId,
          repoIds: [...(entry.projectId === next.projectId ? next : entry).repoIds],
        }))
      )
      const previous = record
      replaceBinding(next)
      try {
        save()
      } catch (error) {
        record = previous
        throw error
      }
      const projected = toProject(next)
      publishProject(projected, 'project.updated')
      return projected
    },
  }
  providers['dev.session.attachRemote'] = async (command, identity) => {
    requireScope(command, input.scope)
    const body = devOperationDecoders['dev.session.attachRemote'].request(command.body)
    return runtime.attachRemoteSession(
      { intentId: body.intentId as string, delegationId: body.delegationId as string },
      () => input.authority.reauthorizeCommand(command, identity)
    )
  }
  for (const [operation, provider] of Object.entries(providers))
    input.authority.registerCommandProvider(operation as DevOperation, provider)
  return runtime
}
