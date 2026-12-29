// Moves the bindings and sessions of one scope's register into another's (see ../carry-over.ts).
import { existsSync } from 'node:fs'

import {
  SESSION_GROUPS_MAX,
  type ProjectRepoBinding,
  type Scope,
} from '../../../../../../packages/types/src/dev-runtime'
import { authorityStoreFile, readOrBringBack } from './store-file'
import { authorityStore } from './register'

/** Restores and owner histories a register keeps at most (`validateStoredRecord`). */
const HISTORY_MAX = 1000

export type CarryRewrite = <T>(value: T) => T

/** One scope's register as it is on disk. Reading it changes nothing. */
export function readAuthority(dataDir: string, scope: Scope) {
  const opened = authorityStore({ dataDir, scope })
  const { record, rowsFormat } = readOrBringBack(opened.storeFile, opened.read)
  return { store: opened.store, record, rowsFormat }
}

/** Whether a scope holds any project or session. A scope never used gets no store by asking. */
export function authorityHoldsWork(dataDir: string, scope: Scope): boolean {
  if (!existsSync(authorityStoreFile(dataDir, scope))) return false
  const { projects, sessions } = readAuthority(dataDir, scope).record
  return projects.length > 0 || sessions.length > 0
}

type Authority = ReturnType<typeof readAuthority>['record']
type Binding = Authority['projects'][number]

/** `list` followed by what `added` has that it does not, by `key`. */
function joined<T>(
  list: readonly T[] | undefined,
  added: readonly T[] | undefined,
  key: (item: T) => string
): T[] {
  const held = new Set((list ?? []).map(key))
  return [...(list ?? []), ...(added ?? []).filter((item) => !held.has(key(item)))]
}

/** A project both scopes have: the destination's, with the folders only the other one had. */
function withFoldersOf(binding: Binding, other: Binding | undefined): Binding {
  if (!other) return binding
  const repoIds = [...new Set([...binding.repoIds, ...other.repoIds])]
  if (repoIds.length === binding.repoIds.length) return binding
  const repos = joined<ProjectRepoBinding>(binding.repos, other.repos, (repo) => repo.repoId)
  return { ...binding, repoIds, repos, version: binding.version + 1 }
}

/**
 * The destination is committed first, in one transaction, and only then does the source let go of
 * what was moved: a crash between the two leaves both, and running it again finishes. A session or
 * project the destination already has under the same id is never replaced.
 */
export function moveAuthority(
  input: Readonly<{ dataDir: string; from: Scope; to: Scope; rewrite: CarryRewrite }>
): void {
  const source = readAuthority(input.dataDir, input.from)
  const { projects, sessions } = source.record
  if (projects.length === 0 && sessions.length === 0) return
  const target = readAuthority(input.dataDir, input.to)
  const moved = input.rewrite(source.record)
  const held = target.record
  const arriving = new Map(moved.projects.map((binding) => [binding.projectId, binding]))
  const next: Authority = {
    ...held,
    projects: joined(
      held.projects.map((binding) => withFoldersOf(binding, arriving.get(binding.projectId))),
      moved.projects,
      (binding) => binding.projectId
    ),
    sessions: [],
    archiveRecords: joined(held.archiveRecords, moved.archiveRecords, (entry) => entry.id),
    checkpointRestoreCommits: joined(
      moved.checkpointRestoreCommits,
      held.checkpointRestoreCommits,
      (entry) => entry.restoreId
    ).slice(-HISTORY_MAX),
    sessionGroups: joined(held.sessionGroups, moved.sessionGroups, (group) => group.id).slice(
      0,
      SESSION_GROUPS_MAX
    ),
    sessionCreates: joined(held.sessionCreates, moved.sessionCreates, (entry) => entry.keyHash),
  }
  const known = new Set(held.sessions.map((session) => session.id))
  const added = moved.sessions.filter((session) => !known.has(session.id))
  const rows = target.rowsFormat ? added : [...held.sessions, ...added]
  const remote = new Set(rows.map((session) => session.id))
  const histories = joined(
    held.remoteOwnerHistory,
    moved.remoteOwnerHistory?.filter((entry) => remote.has(entry.sessionId)),
    (entry) => entry.sessionId
  ).slice(-HISTORY_MAX)
  target.store.commit({
    records: [{ ...next, ...(histories.length > 0 ? { remoteOwnerHistory: histories } : {}) }],
    upserts: rows.map((session) => ({ id: session.id, value: session })),
  })
  source.store.commit({
    records: [
      { scope: input.from, projects: [], sessions: [], archiveRecords: [], sessionCreates: [] },
    ],
    removes: sessions.map((session) => session.id),
  })
}
