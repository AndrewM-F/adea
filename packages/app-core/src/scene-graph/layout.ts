import type { SceneEntity, SceneEntityId, SceneGraph } from './graph'
import { isActiveStatus, type ScenePresentationStatus } from './presentation'

/**
 * Where each scene entity sits on the workspace map (M26.02–M26.05, #24, #25, #489). The layout is a
 * pure function of the graph and the Agent view's conversation order, so the map shows the left
 * sidebar's conversations in the sidebar's order, and a reload, a replay and a clean load place
 * every entity in the same spot. Positions are presentation only: nothing here is part of an
 * entity's identity, and moving an entity never recreates it.
 *
 * - The commons is the workspace's own area. The workspace lead (Octy) stands in it, as do agents
 *   with no 1:1 conversation of their own.
 * - Each conversation is an area. An agent stands in its 1:1 conversation's area.
 * - A conversation's turns are markers in its area, newest first, capped so a busy
 *   conversation never costs more than `maxMarkersPerArea` markers; the rest are counted.
 * - A turn's child jobs are small satellites around its marker.
 * - Coordination routes run from the agent running a live turn to the turn's area: the lead's
 *   dispatch to a conversation, a child job waiting on the person, and so on.
 */
export type SceneRect = Readonly<{ x: number; y: number; width: number; height: number }>
export type ScenePoint = Readonly<{ x: number; y: number }>

export type SceneAreaPlacement = Readonly<{
  kind: 'area'
  entityId: SceneEntityId
  rect: SceneRect
  /** Live work in the area beyond the shown markers. */
  overflow: number
}>
export type ScenePointPlacement = Readonly<{
  kind: 'point'
  entityId: SceneEntityId
  /** The area the entity stands in. */
  areaId: SceneEntityId
  at: ScenePoint
}>
export type ScenePlacement = SceneAreaPlacement | ScenePointPlacement

export type SceneRoute = Readonly<{
  /** Stable key: the turn or child job the route stands for. */
  id: SceneEntityId
  from: SceneEntityId
  to: SceneEntityId
  status: ScenePresentationStatus
  /** Whether the lead runs it: a dispatch by the workspace lead. */
  lead: boolean
}>

export type SceneLayout = Readonly<{
  width: number
  height: number
  /** The commons: the workspace root's own area. */
  commonsId: SceneEntityId
  placements: ReadonlyMap<SceneEntityId, ScenePlacement>
  routes: readonly SceneRoute[]
}>

export type SceneLayoutOptions = Readonly<{
  /** Conversation backend ids in the Agent view sidebar's order; others follow by id. */
  conversationOrder?: readonly string[]
  /** Turn intent ids newest first, as the lead-turn read lists them. */
  turnOrder?: readonly string[]
  columns?: number
  maxMarkersPerArea?: number
}>

export const SCENE_AREA = Object.freeze({ width: 240, height: 150, gap: 24, header: 30 })
const CHARACTER_SPACING = 44
const MARKER_SPACING = 30
const SATELLITE_RADIUS = 13

export function layoutSceneGraph(graph: SceneGraph, options: SceneLayoutOptions = {}): SceneLayout {
  const maxMarkers = Math.max(1, options.maxMarkersPerArea ?? 6)
  const root = graph.entities[0]!
  const commonsId = root.id
  const conversations = graph.entities.filter(({ detail }) => detail.kind === 'conversation')
  const rank = new Map((options.conversationOrder ?? []).map((id, index) => [id, index]))
  const ordered = conversations.toSorted((a, b) => {
    const left = rank.get(a.backendId) ?? Number.MAX_SAFE_INTEGER
    const right = rank.get(b.backendId) ?? Number.MAX_SAFE_INTEGER
    return left - right || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  })
  const areaCount = ordered.length + 1
  const columns = Math.max(
    1,
    Math.min(areaCount, options.columns ?? Math.ceil(Math.sqrt(areaCount)))
  )
  const rows = Math.ceil(areaCount / columns)
  const { width: areaWidth, height: areaHeight, gap, header } = SCENE_AREA
  const rectAt = (slot: number): SceneRect => ({
    x: gap + (slot % columns) * (areaWidth + gap),
    y: gap + Math.floor(slot / columns) * (areaHeight + gap),
    width: areaWidth,
    height: areaHeight,
  })

  const placements = new Map<SceneEntityId, ScenePlacement>()
  const areaRects = new Map<SceneEntityId, SceneRect>()
  const overflow = new Map<SceneEntityId, number>()
  areaRects.set(commonsId, rectAt(0))
  ordered.forEach((conversation, index) => areaRects.set(conversation.id, rectAt(index + 1)))

  // Characters: the lead in the commons; any other agent in the first of its 1:1 conversations,
  // in sidebar order, or in the commons when it has none.
  const home = new Map<SceneEntityId, SceneEntityId>()
  for (const conversation of ordered)
    if (
      conversation.detail.kind === 'conversation' &&
      conversation.detail.conversationKind === 'direct_agent'
    )
      for (const link of conversation.links) if (!home.has(link)) home.set(link, conversation.id)
  const residents = new Map<SceneEntityId, SceneEntity[]>()
  const agents = graph.entities.filter(({ detail }) => detail.kind === 'agent')
  let leadId: SceneEntityId | undefined
  for (const agent of agents) {
    const lead = agent.detail.kind === 'agent' && agent.detail.role === 'lead'
    if (lead) leadId ??= agent.id
    const area = lead ? commonsId : (home.get(agent.id) ?? commonsId)
    const members = residents.get(area)
    if (members) members.push(agent)
    else residents.set(area, [agent])
  }
  for (const [area, members] of residents) {
    const rect = areaRects.get(area)!
    // The lead comes first in the commons so it keeps the same spot as agents come and go.
    const sorted = members.toSorted((a, b) =>
      a.id === leadId ? -1 : b.id === leadId ? 1 : a.id < b.id ? -1 : 1
    )
    const perRow = Math.max(1, Math.floor((rect.width - 16) / CHARACTER_SPACING))
    sorted.forEach((agent, index) =>
      placements.set(agent.id, {
        kind: 'point',
        entityId: agent.id,
        areaId: area,
        at: {
          x: rect.x + 30 + (index % perRow) * CHARACTER_SPACING,
          y: rect.y + header + 26 + Math.floor(index / perRow) * CHARACTER_SPACING,
        },
      })
    )
  }

  // Turns, and their child jobs, in the area of the conversation that holds them.
  const areaOf = (entity: SceneEntity): SceneEntityId => {
    let current: SceneEntity | undefined = entity
    while (current && current.parentId) {
      if (areaRects.has(current.parentId) && current.parentId !== commonsId) return current.parentId
      current = graph.byId.get(current.parentId)
    }
    return commonsId
  }
  const childJobs = new Map<SceneEntityId, SceneEntity[]>()
  for (const entity of graph.entities)
    if (entity.detail.kind === 'child_job' && entity.parentId) {
      const jobs = childJobs.get(entity.parentId)
      if (jobs) jobs.push(entity)
      else childJobs.set(entity.parentId, [entity])
    }
  const shown = new Map<SceneEntityId, number>()
  const routes: SceneRoute[] = []
  // Newest first, as the lead-turn read lists them; turns it does not name follow by id.
  const turnRank = new Map((options.turnOrder ?? []).map((id, index) => [id, index]))
  const turns = graph.entities
    .filter(({ detail }) => detail.kind === 'turn')
    .toSorted(
      (a, b) =>
        (turnRank.get(a.backendId) ?? Number.MAX_SAFE_INTEGER) -
          (turnRank.get(b.backendId) ?? Number.MAX_SAFE_INTEGER) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    )
  for (const entity of turns) {
    const area = areaOf(entity)
    const rect = areaRects.get(area)!
    const index = shown.get(area) ?? 0
    const live = isActiveStatus(entity.presentation.status)
    if (index >= maxMarkers) {
      if (live) overflow.set(area, (overflow.get(area) ?? 0) + 1)
      continue
    }
    shown.set(area, index + 1)
    const at = {
      x: rect.x + rect.width - 22 - (index % 3) * MARKER_SPACING * 1.4,
      y: rect.y + header + 20 + Math.floor(index / 3) * MARKER_SPACING * 1.6,
    }
    placements.set(entity.id, { kind: 'point', entityId: entity.id, areaId: area, at })
    const children = childJobs.get(entity.id) ?? []
    children.forEach((child, childIndex) => {
      const angle = (2 * Math.PI * childIndex) / Math.max(children.length, 1) - Math.PI / 2
      placements.set(child.id, {
        kind: 'point',
        entityId: child.id,
        areaId: area,
        at: {
          x: at.x + Math.cos(angle) * SATELLITE_RADIUS,
          y: at.y + Math.sin(angle) * SATELLITE_RADIUS,
        },
      })
    })
    const agent = entity.links[0]
    if (agent && placements.has(agent) && (live || entity.presentation.status === 'error'))
      routes.push({
        id: entity.id,
        from: agent,
        to: entity.id,
        status: entity.presentation.status,
        lead: agent === leadId,
      })
  }

  for (const [id, rect] of areaRects)
    placements.set(id, { kind: 'area', entityId: id, rect, overflow: overflow.get(id) ?? 0 })

  return {
    width: gap + columns * (areaWidth + gap),
    height: gap + rows * (areaHeight + gap),
    commonsId,
    placements,
    routes,
  }
}
