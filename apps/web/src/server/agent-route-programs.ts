import { parseAgentId } from '@adea-ai/types'
import type { WorkspaceRouteFailure } from './effect/workspace-route'
import type { RequestAuthority } from './effect/request-authority'
import {
  WorkspaceRouteRefusal,
  WorkspaceRouteAgentRevisionConflict,
} from './effect/error-catalogue'
import type { ApiAgentCreateInput, ApiAgentResponse } from '@adea-ai/api-client'
import {
  createAgent,
  listAgentsForUser,
  archiveAgent,
  getAgentForUser,
  AgentRevisionConflictError,
  AgentNotDraftError,
  enableAgent,
  updateAgentPresentation,
  assignAgentToProject,
  ensureWorkspaceLead,
  getWorkspaceLeadForUser,
} from '@adea-ai/db'
import { Clock, Effect } from 'effect'
import { provideRequestDatabase } from './database'
import { RequestDatabase } from './effect/database'
import { isAgentProfilePin } from './agent-profile-request'
import { admitAgentProfilePin } from './agent-profile-pin'
import { withAgentProfileAvailability } from './agent-profile-availability'
import { ControlPlaneProxyError } from './control-plane-client'
import {
  admitPathId,
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from './effect/workspace-route'
import { workspaceJsonResponse } from './workspace-response'
import { parseAgentPresentationChange, parseAgentProjectChange } from './agent-edit-request'
import { readJsonRequest } from './bounded-request-body'

type Context = { params: { agentId: string; workspaceId: string } }

export function agentListProgram(
  request: Request,
  workspaceId: string
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
      const database = yield* RequestDatabase
      const agents = yield* database.use((db) =>
        // The roster lists drafts too, so an imported setup shows up to be reviewed (adea#443).
        listAgentsForUser(db, workspaceId, resolution.principal, { includeDrafts: true })
      )
      const now = yield* Clock.currentTimeMillis
      return workspaceJsonResponse(withAgentProfileAvailability(agents, now), resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    })
  )
}

export function agentCreateProgram(
  request: Request,
  workspaceId: string
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
      // A repeated submit with the same key answers the agent the first one made (adea#443).
      const creationKey = request.headers.get('idempotency-key') ?? undefined
      if (creationKey !== undefined && (!creationKey.trim() || creationKey.length > 128))
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const input = yield* Effect.tryPromise({
        try: async () => {
          if (Number(request.headers.get('content-length') ?? 0) > 65_536) throw new RangeError()
          const body = await request.text()
          if (body.length > 65_536) throw new RangeError()
          return JSON.parse(body) as ApiAgentCreateInput
        },
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      if (
        !input ||
        typeof input.name !== 'string' ||
        !input.name.trim() ||
        !isAgentProfilePin(input) ||
        (input.draft !== undefined && typeof input.draft !== 'boolean') ||
        Object.keys(input).some(
          (key) =>
            ![
              'name',
              'profileId',
              'profileVersion',
              'avatarRef',
              'characterRef',
              'presentationMetadata',
              'roleSummary',
              'projectId',
              'draft',
            ].includes(key)
        )
      )
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const requestDatabase = yield* RequestDatabase
      const database = yield* requestDatabase.client
      return yield* Effect.tryPromise({
        try: async () => {
          admitAgentProfilePin(input)
          const payload: ApiAgentResponse = {
            agent: await createAgent(database, workspaceId, resolution.principal, {
              ...input,
              ...(creationKey ? { creationKey } : {}),
            }),
          }
          return workspaceJsonResponse(payload, resolution, request, { status: 201 })
        },
        catch: (error) =>
          error instanceof ControlPlaneProxyError
            ? new WorkspaceRouteRefusal({
                resolution,
                status: error.status,
                body: { code: error.code, message: error.message },
                headers: { 'cache-control': 'private, no-store' },
              })
            : new WorkspaceRouteUnavailable(),
      })
    })
  )
}

export function agentDetailProgram(
  request: Request,
  { agentId, workspaceId }: Context['params']
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', workspaceId)
      yield* admitPathId(parseAgentId, agentId)
      const database = yield* RequestDatabase
      const agent = yield* database.use((db) =>
        getAgentForUser(db, workspaceId, agentId, resolution.principal)
      )
      if (!agent) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const now = yield* Clock.currentTimeMillis
      const [checked] = withAgentProfileAvailability([agent], now)
      const payload: ApiAgentResponse = { agent: checked! }
      return workspaceJsonResponse(payload, resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    })
  )
}

export function agentRemoveProgram(
  request: Request,
  { agentId, workspaceId }: Context['params']
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
      yield* admitPathId(parseAgentId, agentId)
      const requestDatabase = yield* RequestDatabase
      const database = yield* requestDatabase.client
      yield* Effect.tryPromise({
        try: () => archiveAgent(database, workspaceId, agentId, resolution.principal),
        catch: () => new WorkspaceRouteUnavailable(),
      })
      return workspaceJsonResponse({ archived: true as const }, resolution, request)
    })
  )
}

/** Enable turns a draft on, against the revision the person reviewed: the only way it starts. */
function parseEnableBody(body: unknown): number | undefined {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return undefined
  const keys = Object.keys(body)
  const expected = (body as { expectedRevision?: unknown }).expectedRevision
  return keys.length === 1 &&
    typeof expected === 'number' &&
    Number.isSafeInteger(expected) &&
    expected >= 0
    ? expected
    : undefined
}

export function agentEnableProgram(
  request: Request,
  { agentId, workspaceId }: { agentId: string; workspaceId: string }
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
      yield* admitPathId(parseAgentId, agentId)
      const expected = yield* Effect.tryPromise({
        try: async () => {
          if (Number(request.headers.get('content-length') ?? 0) > 512) return undefined
          return parseEnableBody(await readJsonRequest(request))
        },
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      if (expected === undefined) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const requestDatabase = yield* RequestDatabase
      const database = yield* requestDatabase.client
      return yield* Effect.tryPromise({
        try: async () => {
          const payload: ApiAgentResponse = {
            agent: await enableAgent(
              database,
              workspaceId,
              agentId,
              resolution.principal,
              expected
            ),
          }
          return workspaceJsonResponse(payload, resolution, request)
        },
        catch: (error) =>
          error instanceof AgentRevisionConflictError || error instanceof AgentNotDraftError
            ? new WorkspaceRouteAgentRevisionConflict()
            : new WorkspaceRouteUnavailable(),
      })
    })
  )
}

export function agentPresentationProgram(
  request: Request,
  { agentId, workspaceId }: { agentId: string; workspaceId: string }
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
      yield* admitPathId(parseAgentId, agentId)
      const input = yield* Effect.tryPromise({
        try: async () => {
          if (Number(request.headers.get('content-length') ?? 0) > 16_384) return null
          return parseAgentPresentationChange(await readJsonRequest(request))
        },
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const requestDatabase = yield* RequestDatabase
      const database = yield* requestDatabase.client
      return yield* Effect.tryPromise({
        try: async () => {
          const payload: ApiAgentResponse = {
            agent: await updateAgentPresentation(
              database,
              workspaceId,
              agentId,
              resolution.principal,
              input
            ),
          }
          return workspaceJsonResponse(payload, resolution, request)
        },
        catch: (error) =>
          error instanceof AgentRevisionConflictError
            ? new WorkspaceRouteAgentRevisionConflict()
            : new WorkspaceRouteUnavailable(),
      })
    })
  )
}

export function agentProjectProgram(
  request: Request,
  { agentId, workspaceId }: { agentId: string; workspaceId: string }
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', workspaceId)
      yield* admitPathId(parseAgentId, agentId)
      const input = yield* Effect.tryPromise({
        try: async () => parseAgentProjectChange(await readJsonRequest(request)),
        catch: () => new WorkspaceRouteInvalidRequest(),
      })
      if (!input) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const requestDatabase = yield* RequestDatabase
      const database = yield* requestDatabase.client
      return yield* Effect.tryPromise({
        try: async () => {
          const payload: ApiAgentResponse = {
            agent: await assignAgentToProject(
              database,
              workspaceId,
              agentId,
              resolution.principal,
              input
            ),
          }
          return workspaceJsonResponse(payload, resolution, request)
        },
        catch: (error) =>
          error instanceof AgentRevisionConflictError
            ? new WorkspaceRouteAgentRevisionConflict()
            : new WorkspaceRouteUnavailable(),
      })
    })
  )
}

/** Provisioning takes no fields: an empty JSON object, within 512 bytes, and nothing else. */
async function isEmptyObjectBody(request: Request): Promise<boolean> {
  try {
    if (Number(request.headers.get('content-length') ?? 0) > 512) return false
    const text = await request.text()
    if (text.length > 512) return false
    const body = JSON.parse(text)
    return (
      Boolean(body) &&
      typeof body === 'object' &&
      !Array.isArray(body) &&
      Object.keys(body).length === 0
    )
  } catch {
    return false
  }
}

export function agentLeadProgram(
  request: Request,
  workspaceId: string,
  provision: boolean
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(
        request,
        provision ? 'workspace.update' : 'workspace.read',
        workspaceId
      )
      if (provision && !(yield* Effect.promise(() => isEmptyObjectBody(request))))
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const requestDatabase = yield* RequestDatabase
      const database = yield* requestDatabase.client
      // Structural provisioning and reads do not call a model or resolve credentials.
      return yield* Effect.tryPromise({
        try: async () => {
          const lead = provision
            ? await ensureWorkspaceLead(database, workspaceId, resolution.principal)
            : await getWorkspaceLeadForUser(database, workspaceId, resolution.principal)
          return workspaceJsonResponse({ lead }, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        },
        catch: () => new WorkspaceRouteUnavailable(),
      })
    })
  )
}
