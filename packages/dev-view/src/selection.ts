import type { Scope } from '@adea-ai/types/dev-runtime'
import { sameScope } from '@adea-ai/types/dev-runtime-scope'

/**
 * Pure selection resolution for the Dev shell. The UI never trusts a stored or
 * deep-linked ID: a project/session selection must resolve inside the active
 * scope's projection, and an archived, revoked, stale-generation, cross-scope,
 * or cross-project ID recovers visibly instead of pairing a selection with the
 * wrong project's resources.
 */
export type DevSelectionProjectSession = Readonly<{
  id: string
  archived: boolean
  generation?: number
}>

export type DevSelectionProject = Readonly<{
  id: string
  sessions: readonly DevSelectionProjectSession[]
}>

export type DevSelectionInput = Readonly<{
  scope?: Scope
  projects: readonly DevSelectionProject[]
  requestedProjectId?: string | null
  requestedSessionId?: string | null
  /** The scope a stored/deep-linked selection was created in, when known. */
  requestedScope?: Scope | null
  /** The session generation the selection was bound to, when known. */
  requestedGeneration?: number | null
  /** Sessions the runtime has explicitly revoked. */
  revokedRuntimeSessionIds?: readonly string[]
  /** Projection freshness: an observation older than this is rendered stale. */
  observedAt?: string | null
  staleAfterMs?: number
  now?: string
}>

/** The selection inputs resolved against a pre-built catalog (projects/scope/freshness only). */
export type DevSelectionResolutionInput = Omit<
  DevSelectionInput,
  'projects' | 'revokedRuntimeSessionIds'
>

export type DevSelectionReason =
  | 'project_missing'
  | 'session_missing'
  | 'session_archived'
  | 'session_revoked'
  | 'stale_generation'
  | 'cross_scope'
  | 'project_empty'

const RECOVERY_COPY: Record<Exclude<DevSelectionReason, 'project_empty'>, string> = {
  project_missing: 'That project link is no longer available. The first live project is selected.',
  session_missing: 'That session link is no longer available. A live session is selected.',
  session_archived:
    'That session is archived, so another one is open. You can restore it from Archived sessions.',
  session_revoked: 'That session is no longer active. A live session is selected.',
  stale_generation:
    'That link points to an older session generation. The current session is selected.',
  cross_scope:
    'That link belongs to a different account, workspace, or runtime node. The active scope is selected.',
}

/**
 * What Dev view tells the person when a requested selection had to recover, or undefined for none.
 * A project with no live sessions recovers silently: the project stays selected, with no notice.
 */
export function selectionRecoveryNotice(reason: DevSelectionReason): string | undefined {
  return reason === 'project_empty' ? undefined : RECOVERY_COPY[reason]
}

/**
 * The notice for each selection as it settles, less those for what the person just did here:
 * - closing the open session, when nothing was asked in it, deletes it: that is no broken link;
 * - closing a project's last session leaves the project with none, and the next one started in it
 *   does not stand in for the closed one.
 */
export function createSelectionNotices(): (
  requested: Pick<DevSelectionInput, 'requestedProjectId' | 'requestedSessionId'>,
  result: DevSelection
) => string | undefined {
  let opened: string | undefined
  let closedLast: string | undefined
  return ({ requestedProjectId, requestedSessionId }, result) => {
    if (result.status === 'resolved') {
      opened = result.runtimeSessionId
      closedLast = undefined
    }
    // A defaulting mount (no requested IDs) is silent.
    if (result.status !== 'recovered' || !(requestedProjectId || requestedSessionId))
      return undefined
    if (requestedSessionId) {
      if (result.reason === 'project_empty') closedLast = requestedSessionId
      if (result.reason === 'session_missing' && requestedSessionId === opened) return undefined
      if (result.reason === 'session_archived' && requestedSessionId === closedLast)
        return undefined
    }
    return selectionRecoveryNotice(result.reason)
  }
}

/**
 * Whether the asked-for project is one this window already showed and that is gone since: it was
 * removed, or could not be added. That is not a link that failed, so nothing is said about one,
 * and with no project left the request is dropped.
 */
export function requestedProjectRemoved(
  result: DevSelection,
  requestedProjectId: string | null | undefined,
  shown: ReadonlySet<string>
): boolean {
  if (!requestedProjectId || !shown.has(requestedProjectId)) return false
  return (
    result.status === 'empty' ||
    (result.status === 'recovered' && result.reason === 'project_missing')
  )
}

export type DevSelection =
  | Readonly<{ status: 'resolved'; projectId: string; runtimeSessionId: string; stale?: boolean }>
  | Readonly<{
      status: 'recovered'
      projectId: string
      runtimeSessionId: string
      reason: DevSelectionReason
      stale?: boolean
    }>
  | Readonly<{ status: 'empty' }>

/**
 * Structural equality for a resolved selection. `resolveDevSelection` returns
 * a new object on every call, and the projection reloads after every sidebar
 * mutation: without this, every reload looked like a session switch to
 * everything downstream (terminals re-rendered, hints cleared, the host
 * re-navigated).
 */
export function sameDevSelection(previous: DevSelection, next: DevSelection): boolean {
  if (previous === next) return true
  if (previous.status !== next.status) return false
  if (previous.status === 'empty' || next.status === 'empty') return true
  if (
    previous.projectId !== next.projectId ||
    previous.runtimeSessionId !== next.runtimeSessionId ||
    previous.stale !== next.stale
  ) {
    return false
  }
  return (
    previous.status !== 'recovered' ||
    next.status !== 'recovered' ||
    previous.reason === next.reason
  )
}

/**
 * One switch-independent index of the selectable projects and their sessions. Building it is
 * O(projects + sessions); resolving each subsequent selection is O(1), so a session switch no
 * longer re-maps and re-scans every project/session in the workspace.
 */
export type DevSelectionCatalog = Readonly<{
  projects: readonly DevSelectionProject[]
  projectById: ReadonlyMap<string, DevSelectionProject>
  sessionByIdByProject: ReadonlyMap<string, ReadonlyMap<string, DevSelectionProjectSession>>
  firstLiveByProject: ReadonlyMap<string, DevSelectionProjectSession | undefined>
  revokedRuntimeSessionIds: ReadonlySet<string>
}>

export function createDevSelectionCatalog(
  projects: readonly DevSelectionProject[],
  revokedRuntimeSessionIds: readonly string[] = []
): DevSelectionCatalog {
  const revoked = new Set(revokedRuntimeSessionIds)
  const projectById = new Map<string, DevSelectionProject>()
  const sessionByIdByProject = new Map<string, ReadonlyMap<string, DevSelectionProjectSession>>()
  const firstLiveByProject = new Map<string, DevSelectionProjectSession | undefined>()
  for (const project of projects) {
    if (projectById.has(project.id)) continue
    projectById.set(project.id, project)
    const sessionsById = new Map<string, DevSelectionProjectSession>()
    let firstLive: DevSelectionProjectSession | undefined
    for (const session of project.sessions) {
      if (!sessionsById.has(session.id)) sessionsById.set(session.id, session)
      if (!firstLive && !session.archived && !revoked.has(session.id)) firstLive = session
    }
    sessionByIdByProject.set(project.id, sessionsById)
    firstLiveByProject.set(project.id, firstLive)
  }
  return {
    projects,
    projectById,
    sessionByIdByProject,
    firstLiveByProject,
    revokedRuntimeSessionIds: revoked,
  }
}

export function resolveDevSelectionFromCatalog(
  catalog: DevSelectionCatalog,
  input: DevSelectionResolutionInput
): DevSelection {
  const projects = catalog.projects
  if (projects.length === 0) return { status: 'empty' }
  // Freshness is reported only when the provider supplied an observation and a
  // window; otherwise results carry no `stale` field at all.
  const freshnessEvaluated = input.observedAt != null && input.staleAfterMs !== undefined
  const stale = freshnessEvaluated ? isStale(input) : false
  const decorate = (result: DevSelection & { status: 'resolved' | 'recovered' }): DevSelection =>
    freshnessEvaluated ? { ...result, stale } : result
  // A selection minted in another account/workspace/node is never honored: it
  // recovers to the active scope's first live session.
  if (input.requestedScope && input.scope && !sameScope(input.requestedScope, input.scope)) {
    const fallback = projects[0]!
    const session = catalog.firstLiveByProject.get(fallback.id)
    return decorate({
      status: 'recovered',
      projectId: fallback.id,
      runtimeSessionId: session?.id ?? '',
      reason: 'cross_scope',
    })
  }
  const requestedProject = input.requestedProjectId
    ? catalog.projectById.get(input.requestedProjectId)
    : undefined
  if (input.requestedProjectId && !requestedProject) {
    const fallback = projects[0]!
    const session = catalog.firstLiveByProject.get(fallback.id)
    return decorate({
      status: 'recovered',
      projectId: fallback.id,
      runtimeSessionId: session?.id ?? '',
      reason: 'project_missing',
    })
  }
  const project = requestedProject ?? projects[0]!
  const revoked = catalog.revokedRuntimeSessionIds
  const requestedSession = input.requestedSessionId
    ? catalog.sessionByIdByProject.get(project.id)?.get(input.requestedSessionId)
    : undefined
  if (requestedSession && !requestedSession.archived && !revoked.has(requestedSession.id)) {
    if (
      input.requestedGeneration !== undefined &&
      input.requestedGeneration !== null &&
      requestedSession.generation !== undefined &&
      requestedSession.generation !== input.requestedGeneration
    ) {
      // The stored authority is one ownership epoch behind; do not pair it.
      return decorate({
        status: 'recovered',
        projectId: project.id,
        runtimeSessionId: requestedSession.id,
        reason: 'stale_generation',
      })
    }
    return decorate({
      status: 'resolved',
      projectId: project.id,
      runtimeSessionId: requestedSession.id,
    })
  }
  const live = catalog.firstLiveByProject.get(project.id)
  if (!live)
    return decorate({
      status: 'recovered',
      projectId: project.id,
      runtimeSessionId: '',
      reason: 'project_empty',
    })
  if (requestedSession && revoked.has(requestedSession.id))
    return decorate({
      status: 'recovered',
      projectId: project.id,
      runtimeSessionId: live.id,
      reason: 'session_revoked',
    })
  if (requestedSession && requestedSession.archived)
    return decorate({
      status: 'recovered',
      projectId: project.id,
      runtimeSessionId: live.id,
      reason: 'session_archived',
    })
  // A project chosen with no session asked for: its first live session is the default pick, not a
  // failed link. (This used to report "That session link is no longer available" the moment a
  // project's first session appeared.)
  if (input.requestedProjectId && !input.requestedSessionId)
    return decorate({
      status: 'resolved',
      projectId: project.id,
      runtimeSessionId: live.id,
    })
  return decorate({
    status: 'recovered',
    projectId: project.id,
    runtimeSessionId: live.id,
    reason: 'session_missing',
  })
}

/** One-shot resolution; entry points that switch repeatedly build a catalog once instead. */
export function resolveDevSelection(input: DevSelectionInput): DevSelection {
  const projects = input.projects
  if (projects.length === 0) return { status: 'empty' }
  const freshnessEvaluated = input.observedAt != null && input.staleAfterMs !== undefined
  const stale = freshnessEvaluated ? isStale(input) : false
  const decorate = (result: DevSelection & { status: 'resolved' | 'recovered' }): DevSelection =>
    freshnessEvaluated ? { ...result, stale } : result
  if (input.requestedScope && input.scope && !sameScope(input.requestedScope, input.scope)) {
    const fallback = projects[0]!
    const session = firstLiveSession(fallback, input.revokedRuntimeSessionIds)
    return decorate({
      status: 'recovered',
      projectId: fallback.id,
      runtimeSessionId: session?.id ?? '',
      reason: 'cross_scope',
    })
  }
  const requestedProject = input.requestedProjectId
    ? projects.find((project) => project.id === input.requestedProjectId)
    : undefined
  if (input.requestedProjectId && !requestedProject) {
    const fallback = projects[0]!
    const session = firstLiveSession(fallback, input.revokedRuntimeSessionIds)
    return decorate({
      status: 'recovered',
      projectId: fallback.id,
      runtimeSessionId: session?.id ?? '',
      reason: 'project_missing',
    })
  }
  const project = requestedProject ?? projects[0]!
  const revoked = input.revokedRuntimeSessionIds ?? []
  const requestedSession = input.requestedSessionId
    ? project.sessions.find((session) => session.id === input.requestedSessionId)
    : undefined
  if (requestedSession && !requestedSession.archived && !revoked.includes(requestedSession.id)) {
    if (
      input.requestedGeneration !== undefined &&
      input.requestedGeneration !== null &&
      requestedSession.generation !== undefined &&
      requestedSession.generation !== input.requestedGeneration
    ) {
      return decorate({
        status: 'recovered',
        projectId: project.id,
        runtimeSessionId: requestedSession.id,
        reason: 'stale_generation',
      })
    }
    return decorate({
      status: 'resolved',
      projectId: project.id,
      runtimeSessionId: requestedSession.id,
    })
  }
  const live = firstLiveSession(project, revoked)
  if (!live)
    return decorate({
      status: 'recovered',
      projectId: project.id,
      runtimeSessionId: '',
      reason: 'project_empty',
    })
  if (requestedSession && revoked.includes(requestedSession.id))
    return decorate({
      status: 'recovered',
      projectId: project.id,
      runtimeSessionId: live.id,
      reason: 'session_revoked',
    })
  if (requestedSession && requestedSession.archived)
    return decorate({
      status: 'recovered',
      projectId: project.id,
      runtimeSessionId: live.id,
      reason: 'session_archived',
    })
  if (input.requestedProjectId && !input.requestedSessionId)
    return decorate({
      status: 'resolved',
      projectId: project.id,
      runtimeSessionId: live.id,
    })
  return decorate({
    status: 'recovered',
    projectId: project.id,
    runtimeSessionId: live.id,
    reason: 'session_missing',
  })
}

function firstLiveSession(
  project: DevSelectionProject,
  revoked: readonly string[] = []
): DevSelectionProjectSession | undefined {
  return project.sessions.find((session) => !session.archived && !revoked.includes(session.id))
}

function isStale(input: DevSelectionResolutionInput): boolean {
  if (!input.observedAt || input.staleAfterMs === undefined) return false
  const observed = Date.parse(input.observedAt)
  const now = input.now ? Date.parse(input.now) : Date.now()
  if (Number.isNaN(observed) || Number.isNaN(now)) return false
  return now - observed > input.staleAfterMs
}

/**
 * The projects a Dev selection may resolve to. With the host's cloud project list (the projects
 * the sidebar shows, in its order) that is exactly those: a local binding the sidebar hides (no
 * cloud row, such as a leftover from an old test run) is never selected or recovered to, and a
 * listed project with no binding on this device is still selectable, with no sessions. Without
 * the list (fixtures, a list still loading) the bindings stand as they are.
 */
export function selectableDevProjects(
  bindings: DevSelectionInput['projects'],
  listedProjectIds: readonly string[] | undefined
): DevSelectionInput['projects'] {
  if (!listedProjectIds) return bindings
  const byId = new Map(bindings.map((binding) => [binding.id, binding]))
  return listedProjectIds.map((id) => byId.get(id) ?? { id, sessions: [] })
}

export type DevSessionIndexedProject = Readonly<{
  id: string
  sessions: readonly Readonly<{ id: string }>[]
}>

export type DevSessionIndex<P extends DevSessionIndexedProject> = Readonly<{
  projectsById: ReadonlyMap<string, P>
  sessionById: ReadonlyMap<string, P['sessions'][number]>
  projectIdBySessionId: ReadonlyMap<string, string>
  sessionIds: ReadonlySet<string>
}>

/**
 * Indexes projected projects/sessions once for O(1) reads on every switch and
 * render. Duplicate ids keep the first occurrence, matching ordered scans.
 */
export function createDevSessionIndex<P extends DevSessionIndexedProject>(
  projects: readonly P[]
): DevSessionIndex<P> {
  const projectsById = new Map<string, P>()
  const sessionById = new Map<string, P['sessions'][number]>()
  const projectIdBySessionId = new Map<string, string>()
  const sessionIds = new Set<string>()
  for (const project of projects) {
    if (!projectsById.has(project.id)) projectsById.set(project.id, project)
    for (const session of project.sessions) {
      sessionIds.add(session.id)
      if (projectIdBySessionId.has(session.id)) continue
      projectIdBySessionId.set(session.id, project.id)
      sessionById.set(session.id, session)
    }
  }
  return { projectsById, sessionById, projectIdBySessionId, sessionIds }
}
