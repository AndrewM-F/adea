/*
 * What this device has started and the runtime's lists do not show yet: projects being added and
 * sessions just created. Adding a project or starting a session used to wait for the workspace
 * service's project list, the projection and the worktree list to come back before anything
 * moved, and a selection made before they did recovered as "That project/session link is no
 * longer available". These are drawn and selected at once instead, and dropped as soon as the
 * real lists carry them (or the start failed).
 */
import { createSignal, type Accessor } from 'solid-js'

import type { ExecutionMode, SessionAccess } from '@adea-ai/types/execution-mode'

import type { DevNavBinding, DevNavCloudProject } from './dev-nav-model'

/** A project being added: its row shows (named after the folder or repository) until it is listed. */
export type PendingProject = Readonly<{ id: string; name: string }>

/** A session the sidebar just created, with what its first terminal needs to open. */
export type StartedSession = Readonly<{
  projectId: string
  sessionId: string
  worktreeId: string
  repoId: string
  generation: number
  /** How it runs, as the create answered: a Sandbox session gets its own row at once. */
  executionMode?: ExecutionMode
  /** A locked review (adea#452) reads as one from its first moment. */
  access?: SessionAccess
  /** `Date.now()` when it was created; a start the projection never lists expires. */
  startedAt: number
}>

/** How long a created session is drawn without the projection listing it. */
export const STARTED_SESSION_TTL_MS = 60_000

/** The cloud project list with the projects being added after it, until the list carries them. */
export function withPendingProjects(
  cloud: readonly DevNavCloudProject[] | undefined,
  pending: readonly PendingProject[]
): readonly DevNavCloudProject[] | undefined {
  if (!cloud || pending.length === 0) return cloud
  const listed = new Set(cloud.map((project) => project.id))
  const missing = pending.filter((project) => !listed.has(project.id))
  if (missing.length === 0) return cloud
  const last = cloud.reduce((max, project) => Math.max(max, project.sortOrder), -1)
  return [
    ...cloud,
    ...missing.map((project, index) => ({
      id: project.id,
      name: project.name,
      sortOrder: last + 1 + index,
      sourceKind: 'repository' as const,
    })),
  ]
}

/**
 * The bindings with each started session the projection does not list yet: added to its
 * project's binding, or to a binding of its own while the projection does not list the project.
 * Unchanged (the same array) when there is nothing to add.
 */
export function withStartedSessions(
  bindings: readonly DevNavBinding[],
  started: readonly StartedSession[],
  nameOf: (projectId: string) => string
): readonly DevNavBinding[] {
  if (started.length === 0) return bindings
  const listed = new Set(bindings.flatMap((binding) => binding.sessions.map(({ id }) => id)))
  const missing = started.filter((session) => !listed.has(session.sessionId))
  if (missing.length === 0) return bindings
  const draft = (session: StartedSession) => ({
    id: session.sessionId,
    title: 'Session',
    worktreeId: session.worktreeId,
    state: 'preparing' as const,
    generation: session.generation,
    ...(session.executionMode ? { executionMode: session.executionMode } : {}),
    ...(session.access ? { access: session.access } : {}),
  })
  const next = bindings.map((binding) => {
    const own = missing.filter((session) => session.projectId === binding.id)
    return own.length === 0
      ? binding
      : { ...binding, sessions: [...binding.sessions, ...own.map(draft)] }
  })
  const bound = new Set(bindings.map((binding) => binding.id))
  for (const session of missing) {
    if (bound.has(session.projectId)) continue
    bound.add(session.projectId)
    const own = missing.filter((candidate) => candidate.projectId === session.projectId)
    next.push({
      id: session.projectId,
      name: nameOf(session.projectId),
      repository: session.repoId,
      repoIds: [session.repoId],
      branch: '',
      source: 'local_repo',
      sessions: own.map(draft),
    })
  }
  return next
}

/** The started sessions still worth drawing: not listed yet and not expired. */
export function unlistedStarts(
  started: readonly StartedSession[],
  bindings: readonly DevNavBinding[],
  now: number,
  ttlMs = STARTED_SESSION_TTL_MS
): readonly StartedSession[] {
  if (started.length === 0) return started
  const listed = new Set(bindings.flatMap((binding) => binding.sessions.map(({ id }) => id)))
  const kept = started.filter(
    (session) => !listed.has(session.sessionId) && now - session.startedAt < ttlMs
  )
  return kept.length === started.length ? started : kept
}

/** The project ids a selection may resolve to: the listed ones, then the ones being added. */
export function selectableProjectIds(
  listed: readonly string[] | undefined,
  pending: readonly PendingProject[]
): readonly string[] | undefined {
  if (!listed || pending.length === 0) return listed
  const known = new Set(listed)
  const extra = pending.filter((project) => !known.has(project.id)).map(({ id }) => id)
  return extra.length === 0 ? listed : [...listed, ...extra]
}

/**
 * The projects as the selection resolves them while a start has failed: a project whose last start
 * failed offers no session to fall back to, so its center says "Session didn't start" with the
 * reason instead of moving to another live session (#336 Q15). A session the person picks clears
 * the failure. Unchanged (the same array) with no failure.
 */
export function withoutFailedStartSessions<
  P extends Readonly<{ id: string; sessions: readonly unknown[] }>,
>(projects: readonly P[], failures: ReadonlyMap<string, string>): readonly P[] {
  if (failures.size === 0) return projects
  return projects.map((project) =>
    failures.has(project.id) && project.sessions.length > 0 ? { ...project, sessions: [] } : project
  )
}

/** The shared record of what is starting, owned by the Dev entry and written by its sidebar. */
export type DevPendingStarts = Readonly<{
  projects: Accessor<readonly PendingProject[]>
  addProject(project: PendingProject): void
  removeProject(projectId: string): void
  sessions: Accessor<readonly StartedSession[]>
  addSession(session: StartedSession): void
  /** Drops a started session whose start failed: its row goes at once (#336 Q15). */
  dropSession(sessionId: string): void
  /** Drops the sessions the projection lists now, and expired ones. */
  settleSessions(bindings: readonly DevNavBinding[]): void
  /** Projects with a session start in flight: their center shows the terminal attaching. */
  starting: Accessor<ReadonlySet<string>>
  /** Marks a start in flight for the project; the returned function ends it (once). */
  beginStart(projectId: string): () => void
  /**
   * Why the project's last session start failed, in one line, until a start begins again: the
   * center says so instead of "No terminal open" or a start that never ends (adea#336).
   */
  failures: Accessor<ReadonlyMap<string, string>>
  failStart(projectId: string, reason: string): void
  /** Forgets the project's failed start: the person picked a session (its center shows it again). */
  clearFailure(projectId: string): void
  /** What a slow start is waiting on, in one line, while it runs (a sandbox being made). */
  progress: Accessor<ReadonlyMap<string, string>>
  noteStart(projectId: string, line: string): void
}>

export function createDevPendingStarts(): DevPendingStarts {
  const [projects, setProjects] = createSignal<readonly PendingProject[]>([])
  const [sessions, setSessions] = createSignal<readonly StartedSession[]>([])
  // Starts overlap (an add hands over to its first session's start): each holds its project.
  const [startCounts, setStartCounts] = createSignal<ReadonlyMap<string, number>>(new Map())
  const starting = (): ReadonlySet<string> => new Set(startCounts().keys())
  const [failures, setFailures] = createSignal<ReadonlyMap<string, string>>(new Map())
  const [progress, setProgress] = createSignal<ReadonlyMap<string, string>>(new Map())
  const clearProgress = (projectId: string) =>
    setProgress((current) => {
      if (!current.has(projectId)) return current
      const next = new Map(current)
      next.delete(projectId)
      return next
    })
  const clearFailure = (projectId: string) =>
    setFailures((current) => {
      if (!current.has(projectId)) return current
      const next = new Map(current)
      next.delete(projectId)
      return next
    })
  const shift = (projectId: string, by: 1 | -1) =>
    setStartCounts((current) => {
      const next = new Map(current)
      const count = (next.get(projectId) ?? 0) + by
      if (count > 0) next.set(projectId, count)
      else next.delete(projectId)
      return next
    })
  return {
    projects,
    // Every writer answers nothing: a caller that is an effect body (`(x) => pending.write(x)`)
    // would otherwise hand Solid the setter's value as its cleanup, which it then calls.
    addProject: (project) => {
      setProjects((current) => [...current.filter(({ id }) => id !== project.id), project])
    },
    removeProject: (projectId) => {
      setProjects((current) =>
        current.some(({ id }) => id === projectId)
          ? current.filter(({ id }) => id !== projectId)
          : current
      )
    },
    sessions,
    addSession: (session) => {
      setSessions((current) => [
        ...current.filter(({ sessionId }) => sessionId !== session.sessionId),
        session,
      ])
    },
    dropSession: (sessionId) => {
      setSessions((current) =>
        current.some((session) => session.sessionId === sessionId)
          ? current.filter((session) => session.sessionId !== sessionId)
          : current
      )
    },
    settleSessions: (bindings) => {
      setSessions((current) => unlistedStarts(current, bindings, Date.now()))
    },
    starting,
    beginStart: (projectId) => {
      clearFailure(projectId)
      shift(projectId, 1)
      let ended = false
      return () => {
        if (ended) return
        ended = true
        shift(projectId, -1)
        clearProgress(projectId)
      }
    },
    failures,
    failStart: (projectId, reason) => {
      setFailures((current) => new Map(current).set(projectId, reason))
    },
    clearFailure: (projectId) => {
      clearFailure(projectId)
    },
    progress,
    noteStart: (projectId, line) => {
      setProgress((current) =>
        current.get(projectId) === line ? current : new Map(current).set(projectId, line)
      )
    },
  }
}
