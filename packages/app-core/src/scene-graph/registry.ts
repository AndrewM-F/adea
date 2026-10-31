import type { SceneEntity, SceneEntityId, SceneGraph } from './graph'

/**
 * How the scene must change to go from one graph to the next, as read-model state changes.
 *
 * - `create`: a new entity.
 * - `update`: same entity and parent, changed label, presentation, links or detail.
 * - `replace`: same identity under a different parent; the old resources are disposed and new
 *   ones created, so nothing keeps listeners bound to the old place.
 * - `remove`: the entity is gone; its resources are disposed.
 *
 * Switching workspace removes every entity of the old workspace before any entity of the new one
 * is created. Removals run children first; creations run parents first.
 */
export type SceneChange =
  | Readonly<{ op: 'create'; entity: SceneEntity }>
  | Readonly<{ op: 'update'; previous: SceneEntity; entity: SceneEntity }>
  | Readonly<{ op: 'replace'; previous: SceneEntity; entity: SceneEntity }>
  | Readonly<{ op: 'remove'; previous: SceneEntity }>

export function diffSceneGraph(previous: SceneGraph | undefined, next: SceneGraph | undefined) {
  const changes: SceneChange[] = []
  const prior = previous && next && previous.workspaceId === next.workspaceId ? previous : undefined
  if (previous)
    for (const entity of previous.entities.toReversed())
      if (!prior || !next!.byId.has(entity.id)) changes.push({ op: 'remove', previous: entity })
  if (next)
    for (const entity of next.entities) {
      const old = prior?.byId.get(entity.id)
      if (!old) changes.push({ op: 'create', entity })
      else if (old.parentId !== entity.parentId)
        changes.push({ op: 'replace', previous: old, entity })
      else if (!sameEntity(old, entity)) changes.push({ op: 'update', previous: old, entity })
    }
  return changes as readonly SceneChange[]
}

function sameEntity(a: SceneEntity, b: SceneEntity): boolean {
  return (
    a.label === b.label &&
    JSON.stringify(a.presentation) === JSON.stringify(b.presentation) &&
    a.links.join('\u0000') === b.links.join('\u0000') &&
    JSON.stringify(a.detail) === JSON.stringify(b.detail)
  )
}

/** What a renderer supplies. The registry never touches a renderer type itself. */
export type SceneEntityBinding<Handle> = Readonly<{
  create(entity: SceneEntity): Handle
  update(handle: Handle, entity: SceneEntity, previous: SceneEntity): void
  /** Must release meshes, mixers, listeners and loaded assets held by the handle. */
  dispose(handle: Handle, entity: SceneEntity): void
}>

export type SceneRegistryDiagnostic = Readonly<{
  code: 'dispose_failed' | 'create_failed' | 'update_failed'
  entityId: SceneEntityId
  error: unknown
}>

export type SceneEntityRegistry<Handle> = Readonly<{
  /** Applies the next graph (or `undefined` to clear) and returns the changes it made. */
  apply(next: SceneGraph | undefined): readonly SceneChange[]
  get(id: SceneEntityId): Handle | undefined
  /** Live handles; after `clear` or a workspace switch only the new workspace's remain. */
  readonly size: number
  /** Errors raised by the binding. A failed dispose still forgets the handle. */
  readonly diagnostics: readonly SceneRegistryDiagnostic[]
  clear(): void
}>

/**
 * Keeps one renderer handle per scene entity and drives the binding from graph changes. It is the
 * lifecycle bridge between read models and a scene runtime, and needs no renderer to test.
 */
export function createSceneEntityRegistry<Handle>(
  binding: SceneEntityBinding<Handle>
): SceneEntityRegistry<Handle> {
  const handles = new Map<SceneEntityId, Readonly<{ handle: Handle; entity: SceneEntity }>>()
  const diagnostics: SceneRegistryDiagnostic[] = []
  let current: SceneGraph | undefined

  const dispose = (entity: SceneEntity) => {
    const held = handles.get(entity.id)
    if (!held) return
    handles.delete(entity.id)
    try {
      binding.dispose(held.handle, held.entity)
    } catch (error) {
      diagnostics.push({ code: 'dispose_failed', entityId: entity.id, error })
    }
  }
  const create = (entity: SceneEntity) => {
    try {
      handles.set(entity.id, { handle: binding.create(entity), entity })
    } catch (error) {
      diagnostics.push({ code: 'create_failed', entityId: entity.id, error })
    }
  }

  const apply = (next: SceneGraph | undefined) => {
    const changes = diffSceneGraph(current, next)
    for (const change of changes) {
      switch (change.op) {
        case 'remove':
          dispose(change.previous)
          break
        case 'replace':
          dispose(change.previous)
          create(change.entity)
          break
        case 'create':
          create(change.entity)
          break
        case 'update': {
          const held = handles.get(change.entity.id)
          if (!held) {
            create(change.entity)
            break
          }
          try {
            binding.update(held.handle, change.entity, held.entity)
            handles.set(change.entity.id, { handle: held.handle, entity: change.entity })
          } catch (error) {
            diagnostics.push({ code: 'update_failed', entityId: change.entity.id, error })
          }
          break
        }
      }
    }
    current = next
    return changes
  }

  return {
    apply,
    get: (id) => handles.get(id)?.handle,
    get size() {
      return handles.size
    },
    get diagnostics() {
      return diagnostics
    },
    clear() {
      apply(undefined)
      // Anything a failed create left behind is still released.
      for (const held of handles.values()) dispose(held.entity)
    },
  }
}
