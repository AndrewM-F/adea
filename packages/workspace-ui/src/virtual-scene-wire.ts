import type { SceneGraph, SceneLayout } from '@adea-ai/app-core/scene-graph'
import type { SimSceneEntity } from '@adea-ai/spatial/sim-bridge'

const LABEL_MAX = 200

/**
 * The workspace map's scene, as the Agent Sim engine receives it over the scene channel
 * (docs/specs/sim-bridge-scene.md). It is the map's own graph and layout, not a second model:
 * every entity the map places, plus one route per lead line, in graph order. Threads and tasks the
 * map does not place are not sent.
 */
export function sceneWireEntities(graph: SceneGraph, layout: SceneLayout): SimSceneEntity[] {
  const entities: SimSceneEntity[] = []
  for (const entity of graph.entities) {
    const placement = layout.placements.get(entity.id)
    if (!placement) continue
    const { detail, presentation } = entity
    const base = {
      id: entity.id,
      ...(entity.parentId ? { parentId: entity.parentId } : {}),
      label: entity.label.slice(0, LABEL_MAX),
      status: presentation.status,
      animation: presentation.animation,
      tone: presentation.tone,
    }
    if (placement.kind === 'area') {
      entities.push({
        ...base,
        kind: detail.kind === 'workspace' ? 'workspace' : 'area',
        rect: placement.rect,
      })
      continue
    }
    if (detail.kind === 'agent')
      entities.push({
        ...base,
        kind: 'agent',
        at: placement.at,
        role: detail.role,
        ...(detail.appearance.characterRef ? { characterRef: detail.appearance.characterRef } : {}),
        fallback: detail.appearance.fallback,
      })
    else if (detail.kind === 'turn' || detail.kind === 'child_job')
      entities.push({ ...base, kind: detail.kind, at: placement.at })
  }
  for (const route of layout.routes) {
    const turn = graph.byId.get(route.id)
    if (!turn) continue
    entities.push({
      id: `route:${route.id}`,
      kind: 'route',
      label: turn.label.slice(0, LABEL_MAX),
      status: turn.presentation.status,
      animation: turn.presentation.animation,
      tone: turn.presentation.tone,
      from: route.from,
      to: route.to,
      lead: route.lead,
    })
  }
  return entities
}
