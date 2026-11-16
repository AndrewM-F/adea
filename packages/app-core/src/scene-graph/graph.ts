import type { ApiLeadTurnChild, ApiLeadTurnStatus } from '@adea-ai/api-client'
import type {
  AgentSummary,
  ChannelSummary,
  TaskSummary,
  WorkspaceSceneId,
  WorkspaceSummary,
} from '@adea-ai/types'

import {
  agentRestingStatus,
  childJobStatus,
  isActiveStatus,
  leadTurnStatus,
  mostUrgentStatus,
  scenePresentation,
  taskStatus,
  withRuntime,
  type ScenePresentation,
  type ScenePresentationStatus,
  type SceneRuntimeAvailability,
} from './presentation'

/**
 * The Agent view model, abstracted into a scene-entity graph (M26.01, #23). Virtual view renders
 * this graph; it never owns product state. Every entity is keyed by a stable backend id, so the
 * same backend object maps to the same entity across reloads, replays and partial loads, and no
 * identity depends on a display name, an array index or a runtime session.
 *
 * - `workspace`: the root, bound to the workspace's scene.
 * - `agent`: a durable agent. The workspace lead is the Pi durable assistant (Octy).
 * - `conversation`: an Agent view left-sidebar conversation: 1:1 (`direct_agent`), `group` or
 *   `project`. Its agent participants are links.
 * - `thread`: a per-session thread inside a conversation (the Agent view right sidebar).
 * - `turn`: one lead turn, keyed by its admission intent. Its runtime session is an attribute.
 * - `child_job`: a job a lead turn delegated, keyed by its delegation id.
 * - `task`: a workspace task, under its assigned agent when it has one.
 */
export const sceneEntityKinds = [
  'workspace',
  'agent',
  'conversation',
  'thread',
  'turn',
  'child_job',
  'task',
] as const

export type SceneEntityKind = (typeof sceneEntityKinds)[number]
export type SceneEntityId = `${SceneEntityKind}:${string}`

export function sceneEntityId(kind: SceneEntityKind, backendId: string): SceneEntityId {
  return `${kind}:${backendId}`
}

export function parseSceneEntityId(
  id: string
): Readonly<{ kind: SceneEntityKind; backendId: string }> | undefined {
  const separator = id.indexOf(':')
  if (separator <= 0 || separator === id.length - 1) return undefined
  const kind = id.slice(0, separator)
  if (!(sceneEntityKinds as readonly string[]).includes(kind)) return undefined
  return { kind: kind as SceneEntityKind, backendId: id.slice(separator + 1) }
}

export type SceneAgentAppearance = Readonly<{
  characterRef?: string
  avatarRef?: string
  /** No character reference: the renderer uses its explicit default character. */
  fallback: boolean
}>

type EntityDetail =
  | Readonly<{ kind: 'workspace'; sceneId: WorkspaceSceneId; runtime: SceneRuntimeAvailability }>
  | Readonly<{ kind: 'agent'; role: 'lead' | 'agent'; appearance: SceneAgentAppearance }>
  | Readonly<{ kind: 'conversation'; conversationKind: ChannelSummary['kind'] }>
  | Readonly<{ kind: 'thread'; rootMessageId: string }>
  | Readonly<{ kind: 'turn'; runtimeSessionId?: string }>
  | Readonly<{ kind: 'child_job'; role: string }>
  | Readonly<{ kind: 'task' }>

export type SceneEntity = Readonly<{
  id: SceneEntityId
  backendId: string
  workspaceId: string
  /** The containing entity; `null` only for the workspace root. */
  parentId: SceneEntityId | null
  label: string
  presentation: ScenePresentation
  /** Non-containment relations, sorted: conversation participants, the agent running a turn. */
  links: readonly SceneEntityId[]
  detail: EntityDetail
}>

export type SceneDiagnostic = Readonly<{
  code: 'duplicate_id' | 'orphaned' | 'foreign_workspace'
  entityId: SceneEntityId
  detail: string
}>

export type SceneGraph = Readonly<{
  workspaceId: string
  /** Entities in deterministic order: parents before children, then by id. */
  entities: readonly SceneEntity[]
  byId: ReadonlyMap<SceneEntityId, SceneEntity>
  diagnostics: readonly SceneDiagnostic[]
}>

export type SceneThreadInput = Readonly<{
  conversationId: string
  rootMessageId: string
  title: string
}>

export type SceneTurnInput = Readonly<{
  conversationId: string
  /** The thread the turn's prompt was posted in, when it was posted in one. */
  threadRootMessageId?: string
  /** The agent running the turn; defaults to the conversation's agent, then the workspace lead. */
  agentId?: string
  turn: Pick<
    ApiLeadTurnStatus,
    'intentId' | 'state' | 'availability' | 'reasonCode' | 'runtimeSessionId'
  >
}>

export type SceneChildJobInput = Readonly<{
  intentId: string
  child: Pick<ApiLeadTurnChild, 'delegationId' | 'role' | 'state' | 'awaitingInput'>
}>

/** One workspace's current read models, as the Agent view already holds them. */
export type SceneWorkspaceSnapshot = Readonly<{
  workspace: Pick<WorkspaceSummary, 'id' | 'name' | 'scene'>
  runtime: SceneRuntimeAvailability
  agents: readonly (Pick<
    AgentSummary,
    | 'id'
    | 'workspaceId'
    | 'name'
    | 'lifecycleState'
    | 'isWorkspaceLead'
    | 'characterRef'
    | 'avatarRef'
  > & { profile: Pick<AgentSummary['profile'], 'state'> })[]
  conversations: readonly Pick<
    ChannelSummary,
    'id' | 'workspaceId' | 'kind' | 'title' | 'lifecycleState' | 'agentId' | 'participants'
  >[]
  threads: readonly SceneThreadInput[]
  turns: readonly SceneTurnInput[]
  childJobs: readonly SceneChildJobInput[]
  tasks: readonly Pick<
    TaskSummary,
    'id' | 'workspaceId' | 'title' | 'lifecycleState' | 'agentId' | 'conversation'
  >[]
}>

type Draft = {
  id: SceneEntityId
  backendId: string
  parentId: SceneEntityId | null
  label: string
  /** The entity's own status before aggregation; `undefined` takes the children's status. */
  own: ScenePresentationStatus | undefined
  /** Status when neither the entity nor its children report one. */
  rest: ScenePresentationStatus
  /** Whether the status is aggregated from children (containers) or is the entity's own. */
  aggregates: boolean
  links: Set<SceneEntityId>
  detail: EntityDetail
}

/**
 * Builds the graph from a snapshot. The result depends only on the snapshot's contents, never on
 * the order of its arrays, so a replayed sequence of updates and a clean current-state load
 * produce the same graph.
 */
export function buildSceneGraph(snapshot: SceneWorkspaceSnapshot): SceneGraph {
  const workspaceId = snapshot.workspace.id
  const root = sceneEntityId('workspace', workspaceId)
  const drafts = new Map<SceneEntityId, Draft>()
  const diagnostics: SceneDiagnostic[] = []

  const add = (draft: Draft, owner?: string) => {
    if (owner !== undefined && owner !== workspaceId) {
      diagnostics.push({
        code: 'foreign_workspace',
        entityId: draft.id,
        detail: `belongs to workspace ${owner}`,
      })
      return
    }
    if (drafts.has(draft.id)) {
      diagnostics.push({ code: 'duplicate_id', entityId: draft.id, detail: 'kept the first' })
      return
    }
    drafts.set(draft.id, draft)
  }

  add({
    id: root,
    backendId: workspaceId,
    parentId: null,
    label: snapshot.workspace.name,
    own: undefined,
    rest: 'idle',
    aggregates: true,
    links: new Set(),
    detail: { kind: 'workspace', sceneId: snapshot.workspace.scene, runtime: snapshot.runtime },
  })

  let leadId: SceneEntityId | undefined
  for (const agent of sortById(snapshot.agents)) {
    const id = sceneEntityId('agent', agent.id)
    const lead = agent.isWorkspaceLead === true
    if (lead && agent.workspaceId === workspaceId && !drafts.has(id)) leadId = id
    add(
      {
        id,
        backendId: agent.id,
        parentId: root,
        label: agent.name,
        own: agentRestingStatus(agent),
        rest: 'idle',
        aggregates: false,
        links: new Set(),
        detail: {
          kind: 'agent',
          role: lead ? 'lead' : 'agent',
          appearance: {
            ...(agent.characterRef ? { characterRef: agent.characterRef } : {}),
            ...(agent.avatarRef ? { avatarRef: agent.avatarRef } : {}),
            fallback: !agent.characterRef,
          },
        },
      },
      agent.workspaceId
    )
  }

  const conversationAgent = new Map<SceneEntityId, SceneEntityId>()
  for (const conversation of sortById(snapshot.conversations)) {
    const id = sceneEntityId('conversation', conversation.id)
    const links = new Set<SceneEntityId>()
    for (const participant of conversation.participants)
      if (participant.kind === 'agent') links.add(sceneEntityId('agent', participant.agentId))
    if (conversation.agentId) {
      const agent = sceneEntityId('agent', conversation.agentId)
      links.add(agent)
      conversationAgent.set(id, agent)
    }
    add(
      {
        id,
        backendId: conversation.id,
        parentId: root,
        label: conversation.title,
        own: conversation.lifecycleState === 'archived' ? 'archived' : undefined,
        rest: 'idle',
        aggregates: true,
        links,
        detail: { kind: 'conversation', conversationKind: conversation.kind },
      },
      conversation.workspaceId
    )
  }

  for (const thread of snapshot.threads.toSorted(byKey((t) => t.rootMessageId)))
    add({
      id: sceneEntityId('thread', thread.rootMessageId),
      backendId: thread.rootMessageId,
      parentId: sceneEntityId('conversation', thread.conversationId),
      label: thread.title,
      own: undefined,
      rest: 'idle',
      aggregates: true,
      links: new Set(),
      detail: { kind: 'thread', rootMessageId: thread.rootMessageId },
    })

  for (const input of snapshot.turns.toSorted(byKey((t) => t.turn.intentId))) {
    const conversation = sceneEntityId('conversation', input.conversationId)
    const thread = input.threadRootMessageId
      ? sceneEntityId('thread', input.threadRootMessageId)
      : undefined
    const agent = input.agentId
      ? sceneEntityId('agent', input.agentId)
      : (conversationAgent.get(conversation) ?? leadId)
    add({
      id: sceneEntityId('turn', input.turn.intentId),
      backendId: input.turn.intentId,
      parentId: thread && drafts.has(thread) ? thread : conversation,
      label: 'Turn',
      own: leadTurnStatus(input.turn),
      rest: 'idle',
      aggregates: false,
      links: new Set(agent ? [agent] : []),
      detail: {
        kind: 'turn',
        ...(input.turn.runtimeSessionId ? { runtimeSessionId: input.turn.runtimeSessionId } : {}),
      },
    })
  }

  for (const input of snapshot.childJobs.toSorted(byKey((c) => c.child.delegationId)))
    add({
      id: sceneEntityId('child_job', input.child.delegationId),
      backendId: input.child.delegationId,
      parentId: sceneEntityId('turn', input.intentId),
      label: input.child.role,
      own: childJobStatus(input.child),
      rest: 'idle',
      aggregates: false,
      links: new Set(),
      detail: { kind: 'child_job', role: input.child.role },
    })

  for (const task of sortById(snapshot.tasks)) {
    const links = new Set<SceneEntityId>()
    if (task.conversation.channelId)
      links.add(sceneEntityId('conversation', task.conversation.channelId))
    add(
      {
        id: sceneEntityId('task', task.id),
        backendId: task.id,
        parentId: task.agentId ? sceneEntityId('agent', task.agentId) : root,
        label: task.title,
        own: taskStatus(task.lifecycleState),
        rest: 'idle',
        aggregates: false,
        links,
        detail: { kind: 'task' },
      },
      task.workspaceId
    )
  }

  // A child whose parent is not loaded (a partial page, a reconnect mid-update) is kept under the
  // workspace root and reported, so nothing is silently dropped or left dangling.
  for (const draft of drafts.values()) {
    if (draft.parentId === null || drafts.has(draft.parentId)) continue
    diagnostics.push({
      code: 'orphaned',
      entityId: draft.id,
      detail: `parent ${draft.parentId} is not loaded`,
    })
    draft.parentId = root
  }
  // A link to an entity that is not loaded is dropped: links are relations, not ownership.
  for (const draft of drafts.values())
    for (const link of draft.links) if (!drafts.has(link)) draft.links.delete(link)

  const children = new Map<SceneEntityId, Draft[]>()
  for (const draft of drafts.values()) {
    if (draft.parentId === null) continue
    const siblings = children.get(draft.parentId)
    if (siblings) siblings.push(draft)
    else children.set(draft.parentId, [draft])
  }

  const resolved = new Map<SceneEntityId, ScenePresentationStatus>()
  function statusOf(draft: Draft): ScenePresentationStatus {
    const known = resolved.get(draft.id)
    if (known) return known
    let status: ScenePresentationStatus
    if (draft.own !== undefined && (!draft.aggregates || draft.own === 'archived'))
      status = draft.detail.kind === 'turn' ? mostUrgentOfTurn(draft) : draft.own
    else if (draft.aggregates)
      status = mostUrgentStatus((children.get(draft.id) ?? []).map(statusOf), draft.rest)
    else status = draft.rest
    if (draft.detail.kind !== 'workspace') status = withRuntime(status, snapshot.runtime)
    resolved.set(draft.id, status)
    return status
  }
  // A turn shows its own state, raised to the most urgent of its child jobs while it is live.
  function mostUrgentOfTurn(draft: Draft): ScenePresentationStatus {
    const own = draft.own!
    if (!isActiveStatus(own)) return own
    return mostUrgentStatus([own, ...(children.get(draft.id) ?? []).map(statusOf)], own)
  }

  // A usable agent is animated by the live work it runs: the turns linked to it and the tasks
  // assigned to it. Work that already ended leaves the agent idle, except a failure.
  const agentActivity = new Map<SceneEntityId, ScenePresentationStatus[]>()
  const noteActivity = (agent: SceneEntityId, status: ScenePresentationStatus) => {
    if (!isActiveStatus(status) && status !== 'error') return
    const statuses = agentActivity.get(agent)
    if (statuses) statuses.push(status)
    else agentActivity.set(agent, [status])
  }
  for (const draft of drafts.values()) {
    if (draft.detail.kind === 'turn')
      for (const link of draft.links) noteActivity(link, statusOf(draft))
    if (draft.detail.kind === 'task' && draft.parentId?.startsWith('agent:'))
      noteActivity(draft.parentId, statusOf(draft))
  }
  for (const draft of drafts.values()) {
    if (draft.detail.kind !== 'agent' || draft.own !== undefined) continue
    const activity = agentActivity.get(draft.id)
    if (activity) draft.own = mostUrgentStatus(activity, 'idle')
  }

  const entities: SceneEntity[] = []
  const visit = (draft: Draft) => {
    entities.push({
      id: draft.id,
      backendId: draft.backendId,
      workspaceId,
      parentId: draft.parentId,
      label: draft.label,
      presentation: scenePresentation(statusOf(draft)),
      links: [...draft.links].toSorted(),
      detail: draft.detail,
    })
    for (const child of (children.get(draft.id) ?? []).toSorted(byKey((d) => d.id))) visit(child)
  }
  visit(drafts.get(root)!)

  return {
    workspaceId,
    entities,
    byId: new Map(entities.map((entity) => [entity.id, entity])),
    diagnostics: diagnostics.toSorted(
      byKey((d) => `${d.code}\u0000${d.entityId}\u0000${d.detail}`)
    ),
  }
}

function byKey<T>(key: (value: T) => string) {
  return (a: T, b: T) => {
    const left = key(a)
    const right = key(b)
    return left < right ? -1 : left > right ? 1 : 0
  }
}

function sortById<T extends { id: string }>(values: readonly T[]): T[] {
  return values.toSorted(byKey((value) => value.id))
}
