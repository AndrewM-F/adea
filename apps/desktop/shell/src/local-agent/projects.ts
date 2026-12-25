// Product project metadata for the local Home. Repository/session ownership stays in Core.
import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import type { Project } from '../../../../../packages/types/src/dev-runtime'
import { isWorkspaceAccent, type ProjectSummary } from '../../../../../packages/types/src/index'
import type { DesktopIdentityAuthority } from '../dev-runtime/channel/identity'
import type { LocalAgentResponse } from './service'
import type { LocalAgentStore } from './store'

/** Admission returns a synchronous fence: no await may separate it from a store operation. */
export type LocalProjectAuthorization = (workspaceId: string) => Promise<() => void>

export function createLocalProjectAuthorization(
  identity: DesktopIdentityAuthority,
  isPaused: (workspaceId: string) => boolean
): LocalProjectAuthorization {
  return async (workspaceId) => {
    const scope = identity.currentScope()
    const kind = identity.identityKind()
    const assertCurrent = () => {
      if (kind === 'cloud' || identity.identityKind() !== kind || scope.workspaceId !== workspaceId)
        throw new Error('local_project_scope_unavailable')
      identity.assertCommandScope(scope)
      if (isPaused(workspaceId)) throw new Error('workspace_cleanup_pending')
    }
    assertCurrent()
    // Guest/device eligibility reads local authority only; never rechecks paired cloud here.
    await identity.ensureNodeEligible()
    assertCurrent()
    return assertCurrent
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const response = (status: number, body: unknown): LocalAgentResponse => ({
  handled: true,
  status,
  body,
})
const invalid = () => response(400, { code: 'invalid_request' })
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown) =>
  typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 80
    ? value.trim()
    : undefined

export async function localProjectRequest(input: {
  store: LocalAgentStore
  workspaceId: string
  segments: string[]
  method: string
  body: unknown
  includeArchived: boolean
  boundProjects?: () => readonly Project[]
  authorize?: LocalProjectAuthorization
  now(): string
}): Promise<LocalAgentResponse> {
  const { store, workspaceId, segments, method, body } = input
  try {
    if (!input.authorize) return response(403, { code: 'workspace_unavailable' })
    const assertCurrent = await input.authorize(workspaceId)
    assertCurrent()
    // Everything below is synchronous, including native projection and SQLite writes.
    // Imported guest bindings predate metadata: retain their ids and visibility.
    // Tombstones and explicit metadata always win, so archived/deleted projects stay retired.
    // Each import is appended after the projects already listed; counted once, not per import.
    let listed: number | undefined
    for (const binding of input.boundProjects?.() ?? []) {
      if (binding.scope.workspaceId !== workspaceId)
        throw new Error('local_project_scope_unavailable')
      if (store.hasProject(workspaceId, binding.id)) continue
      listed ??= store.listProjects(workspaceId).length
      const now = input.now()
      const root = binding.repos?.[0]?.canonicalRoot
      store.insertProject({
        id: binding.id,
        workspaceId,
        name: root ? basename(root) : `Local project ${binding.id.slice(0, 8)}`,
        iconKey: 'folder',
        sourceKind: binding.repoIds.length ? 'repository' : 'none',
        accent: null,
        lifecycleState: binding.lifecycle === 'archived' ? 'archived' : 'active',
        visibility: 'workspace',
        sortOrder: listed++,
        createdAt: now,
        updatedAt: now,
        version: 1,
      })
    }
    const [id, action] = segments
    if (segments.length === 0 && method === 'GET')
      return response(
        200,
        store
          .listProjects(workspaceId)
          .filter((p) => input.includeArchived || p.lifecycleState === 'active')
      )
    if (segments.length === 0 && method === 'POST') {
      if (!isObject(body)) return invalid()
      const name = text(body.name),
        iconKey = text(body.iconKey)
      if (
        !name ||
        !iconKey ||
        (body.id !== undefined && (typeof body.id !== 'string' || !UUID.test(body.id))) ||
        (body.sourceKind !== undefined &&
          body.sourceKind !== 'none' &&
          body.sourceKind !== 'repository')
      )
        return invalid()
      const projectId = typeof body.id === 'string' ? body.id.toLowerCase() : randomUUID()
      const existing = store.project(workspaceId, projectId)
      if (existing)
        return existing.deleted ||
          existing.summary.name !== name ||
          existing.summary.iconKey !== iconKey ||
          existing.summary.sourceKind !== (body.sourceKind ?? 'none')
          ? response(409, { code: 'project_conflict' })
          : response(200, { project: existing.summary })
      const now = input.now()
      const project: ProjectSummary = {
        id: projectId,
        workspaceId,
        name,
        iconKey,
        sourceKind: body.sourceKind ?? 'none',
        accent: null,
        lifecycleState: 'active',
        visibility: 'workspace',
        sortOrder: store
          .listProjects(workspaceId)
          .reduce((max, p) => Math.max(max, p.sortOrder + 1), 0),
        createdAt: now,
        updatedAt: now,
        version: 1,
      }
      store.insertProject(project)
      return response(201, { project })
    }
    if (!id || !UUID.test(id) || segments.length > 2) return response(404, { code: 'not_found' })
    const record = store.project(workspaceId, id.toLowerCase())
    if (!record || record.deleted) return response(404, { code: 'not_found' })
    const current = record.summary
    if (segments.length === 1 && method === 'GET') return response(200, { project: current })
    if (segments.length === 1 && method === 'PATCH') {
      if (!isObject(body)) return invalid()
      const patch: Partial<Pick<ProjectSummary, 'name' | 'iconKey' | 'accent' | 'sourceKind'>> = {}
      for (const field of ['name', 'iconKey'] as const) {
        if (!(field in body)) continue
        const value = text(body[field])
        if (!value) return invalid()
        Object.assign(patch, { [field]: value })
      }
      if ('sourceKind' in body) {
        if (body.sourceKind !== 'none' && body.sourceKind !== 'repository') return invalid()
        Object.assign(patch, { sourceKind: body.sourceKind })
      }
      if ('accent' in body) {
        if (body.accent !== null && !isWorkspaceAccent(body.accent)) return invalid()
        Object.assign(patch, { accent: body.accent })
      }
      if (Object.keys(patch).length === 0) return invalid()
      const project = { ...current, ...patch, version: current.version + 1, updatedAt: input.now() }
      store.saveProject(project)
      return response(200, { project })
    }
    if (segments.length === 1 && method === 'DELETE') {
      if (current.lifecycleState !== 'archived')
        store.saveProject({
          ...current,
          lifecycleState: 'archived',
          version: current.version + 1,
          updatedAt: input.now(),
        })
      return response(200, { archived: true })
    }
    if (action === 'restore' && method === 'POST') {
      if (!isObject(body) || body.confirmed !== true || !Number.isInteger(body.expectedVersion))
        return invalid()
      if (body.expectedVersion !== current.version || current.lifecycleState !== 'archived')
        return response(409, { code: 'version_conflict' })
      const project = {
        ...current,
        lifecycleState: 'active' as const,
        version: current.version + 1,
        updatedAt: input.now(),
      }
      store.saveProject(project)
      return response(200, { project })
    }
    if (action === 'delete' && method === 'POST') {
      store.saveProject({ ...current, version: current.version + 1, updatedAt: input.now() }, true)
      return response(200, { deleted: true })
    }
    // Unknown project subroutes must not leak a local-only id to hosted services.
    return response(501, { code: 'local_project_operation_unavailable' })
  } catch {
    return response(403, { code: 'workspace_unavailable' })
  }
}
