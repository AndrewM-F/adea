// Carries the projects and sessions a person made signed out into their own workspace when they
// sign in (docs/specs/desktop-auth.md, "Signed-out work follows a sign-in").
//
// Everything the Dev Runtime keeps names the scope it belongs to. A sign-in changes one part of
// that, the workspace, so the signed-out ("guest") records were left behind: nothing was lost, and
// nothing was on screen. A carry rewrites them for the account's personal workspace. It runs while
// no host is composed: after the signed-out one is retired and before the account's is made.
//
// - The plan is written first (`identity/carried-over.json`) and every step can be repeated, so a
//   crash or a full disk in the middle is finished by the next start, with the same plan.
// - Everything is read before anything is written. A store that cannot be read stops the carry with
//   nothing changed.
// - Ids stay as they are, so terminals, agents and checkouts keep running. Only a folder the
//   account's workspace already has takes that workspace's ids: the sessions join its project
//   instead of a second one appearing for the same folder.
// - Running terminals name their scope in Herdr Core. The terminal backend follows `sessions()`.
// - A project's name lives with the account's service. The window makes the carried projects there
//   under the same ids (`waiting`), and says so (`settle`).
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { basename, join } from 'node:path'
import { Database } from 'bun:sqlite'

import type { Scope } from '../../../../../packages/types/src/dev-runtime'
import { sameScope } from '../../../../../packages/types/src/dev-runtime-scope'
import type { ProjectSummary } from '../../../../../packages/types/src/index'
import { browserLaneProfileDirectory } from './browser/engine'
import { deriveLaneProfileId } from './browser/lane-registry'
import type { CarriedSessions } from './carried-sessions'
import { createFollowUpStorage } from './harness/follow-up-storage'
import { HARNESS_RUNS_FILE } from './harness/runs'
import { SESSION_EVENTS_FILE } from './harness/events'
import { createDurableJsonStore, writeOwnerOnlyAtomic } from './host-store'
import { authorityHoldsWork, moveAuthority, readAuthority } from './project-session/carry'
import { projectFoldersPath } from './projects/project-folders'
import { projectInstancesPath } from './projects/project-instances'

/** A carried project the account's service does not have yet. */
type CarriedProject = Readonly<{
  projectId: string
  name: string
  iconKey: string
  sourceKind: 'none' | 'repository'
  accent: ProjectSummary['accent']
  archived: boolean
}>

type CarryRecord = CarriedSessions &
  Readonly<{
    id: string
    state: 'moving' | 'moved'
    startedAt: string
    /** Every project this carry took, so a chat kept signed out never carries its project again. */
    projectIds: readonly string[]
    /** Those still to be made in the account. */
    projects: readonly CarriedProject[]
    /** The window moved what it keeps for these sessions. */
    settled?: true
  }>

/** The signed-out Home's own project list. */
export type HomeProjects = Readonly<{
  /** Archived ones too. */
  list(workspaceId: string): readonly ProjectSummary[]
  /** Its chats or tasks hold something, and those stay in the signed-out Home. */
  inUse(workspaceId: string, projectId: string): boolean
  leave(workspaceId: string, projectId: string): void
}>

type Entry = Record<string, unknown>
type Envelope = { records: Entry[] } & Entry

/** Stores every scope shares, one record per item, each naming its scope. */
const SHARED_STORES = [
  'roots/bookmarks.json',
  'grants/grants.json',
  'repos/registry.json',
  'worktrees/worktrees.json',
  'worktrees/creating.json',
  'worktrees/leases.json',
  'task-folders/task-folders.json',
  'resources/cleanup-policies.json',
  'project-actions/approvals.json',
  'project-actions/overrides.json',
  'harness/acp-connections.json',
  'harness/runs.json',
  'harness/session-events.json',
] as const
/** Carries remembered: their terminals may still name the scope they left. */
const CARRIES_KEPT = 50
/** What the account's service takes for a project's name. */
const PROJECT_NAME_MAX = 80

const isEntry = (value: unknown): value is Entry =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The value for the new scope: every record of the old one renamed, every changed id replaced. */
function rewriter({ from, to, ids }: Pick<CarriedSessions, 'from' | 'to' | 'ids'>) {
  const rewrite = (value: unknown): unknown => {
    if (typeof value === 'string') return Object.hasOwn(ids, value) ? ids[value] : value
    if (Array.isArray(value)) return value.map(rewrite)
    if (!isEntry(value)) return value
    const next = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, rewrite(item)])
    )
    return sameScope(value as unknown as Scope, from) ? { ...next, ...to } : next
  }
  return rewrite as <T>(value: T) => T
}

function readJson(file: string): Entry | undefined {
  if (!existsSync(file)) return undefined
  const value: unknown = JSON.parse(readFileSync(file, 'utf8'))
  if (!isEntry(value)) throw new Error(`${basename(file)} is not an object`)
  return value
}

export function createCarryOver(options: {
  dataDir: string
  home?: HomeProjects
  log?: (line: string) => void
  now?: () => Date
}) {
  const { dataDir, home, log = () => undefined, now = () => new Date() } = options
  const runtime = (...parts: string[]) => join(dataDir, 'dev-runtime', ...parts)
  const journal = createDurableJsonStore<CarryRecord>({
    file: runtime('identity', 'carried-over.json'),
    schemaVersion: 1,
    label: 'carried-over projects',
    onNewer: 'replace',
  })
  /** This run could not carry: tried again at the next start, not at every selection. */
  let failed = false

  const save = (record: CarryRecord) => {
    const others = journal.load().records.filter((entry) => entry.id !== record.id)
    journal.save([...others, record].slice(-CARRIES_KEPT))
  }

  function readShared(store: string): Envelope | undefined {
    const value = readJson(runtime(store))
    if (value && !Array.isArray(value.records)) throw new Error(`${store} has no records`)
    return value as Envelope | undefined
  }

  const inScope = (scope: Scope) => (entry: Entry) =>
    isEntry(entry) && sameScope(entry.scope as Scope | undefined, scope)

  /** The signed-out Home's projects no carry has taken. */
  function homeProjects(from: Scope): readonly ProjectSummary[] {
    const taken = new Set(journal.load().records.flatMap((record) => record.projectIds))
    return (home?.list(from.workspaceId) ?? []).filter((project) => !taken.has(project.id))
  }

  /** What the destination already has for the same folders, by the id the source has for it. */
  function sameFolders(from: Scope, to: Scope): Record<string, string> {
    const ids: Record<string, string> = {}
    for (const [store, live] of [
      ['roots/bookmarks.json', (entry: Entry) => entry.state === 'active'],
      ['repos/registry.json', (entry: Entry) => entry.lifecycle !== 'unavailable'],
      [
        'worktrees/worktrees.json',
        (entry: Entry) =>
          !entry.archived && entry.lifecycle !== 'cleaned' && entry.lifecycle !== 'quarantined',
      ],
    ] as const) {
      const records = readShared(store)?.records ?? []
      const held = new Map(
        records
          .filter((entry) => inScope(to)(entry) && live(entry))
          .map((entry) => [entry.canonicalRoot, entry.id as string])
      )
      for (const entry of records.filter(inScope(from))) {
        const same = held.get(entry.canonicalRoot)
        if (same) ids[entry.id as string] = same
      }
    }
    const theirs = readAuthority(dataDir, to).record.projects.filter(
      (binding) => binding.lifecycle !== 'archived'
    )
    for (const binding of readAuthority(dataDir, from).record.projects)
      for (const repo of binding.repos ?? []) {
        const match = theirs.find((other) =>
          other.repos?.some((each) => each.canonicalRoot === repo.canonicalRoot)
        )
        const held = match?.repos?.find((each) => each.canonicalRoot === repo.canonicalRoot)
        if (!match || !held) continue
        if (match.projectId !== binding.projectId) ids[binding.projectId] ??= match.projectId
        if (held.repoId !== repo.repoId) ids[repo.repoId] ??= held.repoId
        if (repo.rootBookmarkId && held.rootBookmarkId)
          if (held.rootBookmarkId !== repo.rootBookmarkId)
            ids[repo.rootBookmarkId] ??= held.rootBookmarkId
      }
    return ids
  }

  function plan(from: Scope, to: Scope): CarryRecord {
    // Read what will be rewritten first, so a damaged store stops this before anything changed.
    for (const store of SHARED_STORES) readShared(store)
    for (const [path] of listFiles(from)) readJson(path)
    for (const [path] of listFiles(to)) readJson(path)
    const { record } = readAuthority(dataDir, from)
    const ids = sameFolders(from, to)
    const listed = new Map(
      (home?.list(from.workspaceId) ?? []).map((project) => [project.id, project])
    )
    const bound = new Map(record.projects.map((binding) => [binding.projectId, binding]))
    const projectIds = [
      ...new Set([...bound.keys(), ...homeProjects(from).map((project) => project.id)]),
    ]
    const waiting = projectIds.filter((id) => !Object.hasOwn(ids, id))
    // A project kept signed out for its chat may have gone to another account before. Its id is
    // taken there, so here it is a project of its own.
    const elsewhere = new Set(
      journal
        .load()
        .records.filter((carry) => carry.to.workspaceId !== to.workspaceId)
        .flatMap((carry) => carry.projectIds)
    )
    for (const id of waiting) if (elsewhere.has(id)) ids[id] = randomUUID()
    return {
      id: randomUUID(),
      from,
      to,
      ids,
      sessions: record.sessions.map((session) => session.id),
      state: 'moving',
      startedAt: now().toISOString(),
      projectIds,
      projects: waiting.map((id) => {
        const known = listed.get(id)
        const binding = bound.get(id)
        const root = binding?.repos?.[0]?.canonicalRoot
        // As the signed-out Home names a project it has no name for (local-agent/projects.ts).
        const name = known?.name ?? (root ? basename(root) : `Local project ${id.slice(0, 8)}`)
        const bindsRepo = known
          ? known.sourceKind === 'repository'
          : Boolean(binding?.repoIds.length)
        return {
          projectId: ids[id] ?? id,
          name: name.slice(0, PROJECT_NAME_MAX),
          iconKey: known?.iconKey ?? 'folder',
          sourceKind: bindsRepo ? 'repository' : 'none',
          accent: known?.accent ?? null,
          archived: (known?.lifecycleState ?? binding?.lifecycle) === 'archived',
        }
      }),
    }
  }

  /** The files one scope has to itself, with the list each holds. */
  const listFiles = (scope: Scope) =>
    [
      [projectFoldersPath(dataDir, scope), 'folders'],
      [projectInstancesPath(dataDir, scope), 'instances'],
      [folderSyncPath(scope, 'pairs'), 'pairs'],
      [folderSyncPath(scope, 'accepted'), 'accepted'],
    ] as const
  const folderSyncPath = (scope: Scope, list: string) =>
    runtime('folder-sync', `${list}-${scopeDigest(scope)}.json`)

  function moveShared(store: string, record: CarryRecord): void {
    const stored = readShared(store)
    const leaving = stored?.records.filter(inScope(record.from)) ?? []
    if (!stored || leaving.length === 0) return
    const arrived = leaving.filter((entry) => !Object.hasOwn(record.ids, String(entry.id)))
    const rewrite = rewriter(record)
    let kept = stored.records.filter((entry) => !inScope(record.from)(entry))
    // A folder both had keeps the destination's record, which now names both sides' projects.
    if (store === 'repos/registry.json')
      kept = kept.map((entry) => {
        const same = leaving.filter((each) => record.ids[String(each.id)] === entry.id)
        if (same.length === 0) return entry
        const own = entry.projectIds as string[]
        const projectIds = [
          ...new Set([...own, ...same.flatMap((each) => rewrite(each.projectIds as string[]))]),
        ]
        return projectIds.length === own.length
          ? entry
          : { ...entry, projectIds, version: (entry.version as number) + 1 }
      })
    const settings = new Set(
      store === 'project-actions/overrides.json'
        ? kept.filter(inScope(record.to)).map((entry) => entry.projectId)
        : []
    )
    const records = [
      ...kept,
      ...arrived.map(rewrite).filter((entry) => !settings.has(entry.projectId)),
    ]
    writeOwnerOnlyAtomic(runtime(store), JSON.stringify({ ...stored, records }))
  }

  /** The run and event journals: one JSON value a line, a line that cannot be read left as it is. */
  function moveJournal(file: string, record: CarryRecord): void {
    const path = join(dataDir, file)
    if (!existsSync(path)) return
    const rewrite = rewriter(record)
    const text = readFileSync(path, 'utf8')
    if (!text.includes(record.from.workspaceId)) return
    const lines = text.split('\n').map((line) => {
      if (!line.includes(record.from.workspaceId)) return line
      try {
        return JSON.stringify(rewrite(JSON.parse(line)))
      } catch {
        return line
      }
    })
    writeOwnerOnlyAtomic(path, lines.join('\n'))
  }

  function moveListFiles(record: CarryRecord): void {
    const rewrite = rewriter(record)
    const targets = listFiles(record.to)
    listFiles(record.from).forEach(([source, list], index) => {
      const leaving = readJson(source)
      if (!leaving) return
      const target = targets[index]![0]
      const held = readJson(target)
      const own = (held?.[list] as Entry[] | undefined) ?? []
      // One folder of a project is one entry; a synced pair has its own id.
      const key = (entry: Entry) =>
        entry.pairId
          ? `${entry.pairId}`
          : JSON.stringify([entry.projectId, entry.hostId, entry.path])
      const taken = new Set(own.map(key))
      const mains = new Set(own.map((entry) => entry.instanceId))
      const arrived = rewrite((leaving[list] as Entry[] | undefined) ?? []).filter(
        (entry) => !taken.has(key(entry)) && !(entry.instanceId && mains.has(entry.instanceId))
      )
      if (arrived.length > 0)
        writeOwnerOnlyAtomic(
          target,
          JSON.stringify({ ...leaving, ...held, [list]: [...own, ...arrived] }, null, 2)
        )
      rmSync(source, { force: true })
    })
  }

  /** Saved credentials are sealed by their own id, so only the scope beside them changes. */
  function moveCredentials(record: CarryRecord): void {
    const file = runtime('vault', 'credentials.sqlite3')
    if (!existsSync(file)) return
    const db = new Database(file, { strict: true })
    try {
      const row = db.query('SELECT payload FROM durable_store_records WHERE id = 1').get() as {
        payload: string
      } | null
      if (!row?.payload.includes(record.from.workspaceId)) return
      db.query('UPDATE durable_store_records SET payload = ? WHERE id = 1').run(
        JSON.stringify(rewriter(record)(JSON.parse(row.payload)))
      )
    } finally {
      db.close()
    }
  }

  /** Messages that wait for a busy agent are sealed for their scope, so they are sealed again. */
  function moveFollowUps(record: CarryRecord): void {
    const source = createFollowUpStorage({ dataDir, scope: record.from })
    const rows = (readJson(source.storageFile)?.records ?? []) as {
      runtimeSessionId: string
      generation: number
    }[]
    if (rows.length === 0) return
    const target = createFollowUpStorage({ dataDir, scope: record.to })
    const rewrite = rewriter(record)
    for (const { runtimeSessionId, generation } of rows)
      if (target.load(runtimeSessionId) === undefined)
        target.save(runtimeSessionId, generation, rewrite(source.load(runtimeSessionId)))
    rmSync(source.storageFile, { force: true })
  }

  /** The sign-ins kept in a session's browser panes. */
  function moveBrowserProfiles(record: CarryRecord): void {
    for (const sessionId of record.sessions)
      for (const kind of ['human_embedded', 'task_owned', 'user_context'] as const) {
        const [source, target] = [record.from, record.to].map((scope) =>
          browserLaneProfileDirectory(
            { profileDirectory: deriveLaneProfileId(scope, sessionId, kind) },
            dataDir
          )
        ) as [string, string]
        if (existsSync(source) && !existsSync(target)) renameSync(source, target)
      }
  }

  /** What a carry can do without: it must never hold back the projects. */
  function attempt(what: string, step: () => void): void {
    try {
      step()
    } catch (error) {
      log(`carry-over: ${what} stayed behind (${reasonOf(error)})`)
    }
  }

  function move(record: CarryRecord): void {
    for (const store of SHARED_STORES) moveShared(store, record)
    for (const file of [HARNESS_RUNS_FILE, SESSION_EVENTS_FILE]) moveJournal(file, record)
    moveListFiles(record)
    attempt('saved credentials', () => moveCredentials(record))
    attempt('waiting messages', () => moveFollowUps(record))
    attempt('browser sign-ins', () => moveBrowserProfiles(record))
    moveAuthority({ dataDir, from: record.from, to: record.to, rewrite: rewriter(record) })
    attempt('the signed-out project list', () => {
      for (const id of record.projectIds)
        if (home && !home.inUse(record.from.workspaceId, id))
          home.leave(record.from.workspaceId, id)
    })
    save({ ...record, state: 'moved' })
  }

  const unfinished = () => journal.load().records.filter((record) => record.state === 'moving')

  function anythingIn(scope: Scope): boolean {
    return authorityHoldsWork(dataDir, scope) || homeProjects(scope).length > 0
  }

  return {
    /** Whether `run` has something to do. */
    pending(from: Scope): boolean {
      if (failed) return false
      try {
        return unfinished().length > 0 || anythingIn(from)
      } catch {
        return false
      }
    },
    /**
     * `to` is absent while no account is signed in: only a carry that was cut short is finished.
     * Never throws: work that cannot be carried now stays where it was, or is finished later.
     */
    run(from: Scope, to?: Scope): void {
      if (failed) return
      try {
        for (const record of unfinished()) move(record)
        if (!to || sameScope(from, to) || !anythingIn(from)) return
        const record = plan(from, to)
        save(record)
        move(record)
        log(
          `carry-over: ${record.projectIds.length} project(s) and ${record.sessions.length} session(s) made signed out are now in the account's workspace`
        )
      } catch (error) {
        failed = true
        log(`carry-over: not finished, tried again at the next start (${reasonOf(error)})`)
      }
    },
    /** Every carry whose terminals may still name the scope they left. */
    sessions(): readonly CarriedSessions[] {
      try {
        return journal.load().records
      } catch {
        return []
      }
    },
    /** What the window still has to do for one workspace: its own stored state, and the projects. */
    waiting(workspaceId: string) {
      const records = journal
        .load()
        .records.filter(
          (record) => record.state === 'moved' && record.to.workspaceId === workspaceId
        )
      return {
        moves: records
          .filter((record) => !record.settled)
          .map(({ from, to, ids }) => ({ from, to, ids })),
        projects: records.flatMap((record) => record.projects),
      }
    },
    /** The window moved its own state, and the account has these projects now or never will. */
    settle(workspaceId: string, projectIds: readonly string[]): void {
      const done = new Set(projectIds)
      journal.save(
        journal.load().records.map((record) =>
          record.to.workspaceId === workspaceId
            ? {
                ...record,
                settled: true,
                projects: record.projects.filter((project) => !done.has(project.projectId)),
              }
            : record
        )
      )
    },
  }
}

export type CarryOver = ReturnType<typeof createCarryOver>

const reasonOf = (error: unknown) =>
  (error as { message?: unknown } | undefined)?.message ?? 'unknown error'

const scopeDigest = (scope: Scope) =>
  createHash('sha256')
    .update(JSON.stringify([scope.accountId, scope.workspaceId, scope.runtimeNodeId]))
    .digest('hex')
