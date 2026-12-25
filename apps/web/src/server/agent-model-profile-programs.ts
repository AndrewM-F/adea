// Named model and effort choices for a signed-in workspace's Agents (adea#437): list, create, edit
// and delete them, and pick one for an Agent. Anyone in the workspace reads them; changing them or
// an Agent's pick takes the workspace's update permission, like the rest of an Agent's setup.
import { parseAgentId } from '@adea-ai/types'
import {
  AGENT_MODEL_PROFILE_THINKING_LEVELS,
  AgentModelProfileConflictError,
  AgentModelProfileLimitError,
  AgentModelProfileNameTakenError,
  createAgentModelProfile,
  deleteAgentModelProfile,
  listAgentModelProfiles,
  setAgentModelProfile,
  updateAgentModelProfile,
  type AgentModelProfileInput,
  type AgentModelProfileRecord,
  type AgentModelProfileThinkingLevel,
} from '@adea-ai/db'
import { Clock, Effect } from 'effect'
import { withAgentProfileAvailability } from './agent-profile-availability'
import { readJsonRequest } from './bounded-request-body'
import { provideRequestDatabase } from './database'
import { RequestDatabase } from './effect/database'
import {
  storeRefusal,
  WorkspaceRouteRefusal,
  type WorkspaceRouteFailure,
} from './effect/error-catalogue'
import type { RequestAuthority } from './effect/request-authority'
import {
  admitPathId,
  admitWorkspaceRoute,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from './effect/workspace-route'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse } from './workspace-response'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const BODY_LIMIT = 4096
const REF = /^[\x21-\x7e]{1,200}$/

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A profile as the person typed it: a name, a model on the machine, and an optional effort. */
export function parseAgentModelProfileInput(
  value: unknown,
  extraKeys: readonly string[] = []
): AgentModelProfileInput | undefined {
  if (!record(value)) return undefined
  const allowed = ['name', 'connectionRef', 'providerModel', 'thinkingLevel', ...extraKeys]
  if (Object.keys(value).some((key) => !allowed.includes(key))) return undefined
  const name = typeof value.name === 'string' ? value.name.trim() : ''
  if (!name || name.length > 40 || [...name].some((char) => char.charCodeAt(0) < 0x20))
    return undefined
  if (typeof value.connectionRef !== 'string' || !REF.test(value.connectionRef)) return undefined
  if (typeof value.providerModel !== 'string' || !REF.test(value.providerModel)) return undefined
  const thinkingLevel = value.thinkingLevel ?? null
  if (
    thinkingLevel !== null &&
    !AGENT_MODEL_PROFILE_THINKING_LEVELS.includes(thinkingLevel as AgentModelProfileThinkingLevel)
  )
    return undefined
  return {
    name,
    connectionRef: value.connectionRef,
    providerModel: value.providerModel,
    thinkingLevel: thinkingLevel as AgentModelProfileThinkingLevel | null,
  }
}

export function parseAgentModelProfileUpdate(
  value: unknown
): (AgentModelProfileInput & { expectedRevision: number }) | undefined {
  const input = parseAgentModelProfileInput(value, ['expectedRevision'])
  if (!input || !record(value)) return undefined
  const expected = value.expectedRevision
  return typeof expected === 'number' && Number.isSafeInteger(expected) && expected >= 1
    ? { ...input, expectedRevision: expected }
    : undefined
}

/** `{ modelProfileId }`: a profile of this workspace, or null for the workspace default. */
export function parseAgentModelProfilePick(value: unknown): string | null | undefined {
  if (!record(value) || Object.keys(value).join() !== 'modelProfileId') return undefined
  if (value.modelProfileId === null) return null
  return typeof value.modelProfileId === 'string' && UUID.test(value.modelProfileId)
    ? value.modelProfileId.toLowerCase()
    : undefined
}

const noStore = { headers: { 'cache-control': 'private, no-store' } }

const refuse = (resolution: WorkspacePrincipalResolution, code: string, message: string) =>
  new WorkspaceRouteRefusal({
    resolution,
    status: 409,
    body: { code, message },
    headers: noStore.headers,
  })

const failure = (resolution: WorkspacePrincipalResolution) =>
  storeRefusal((error) => {
    if (error instanceof AgentModelProfileNameTakenError)
      return refuse(resolution, 'AGENT_MODEL_PROFILE_NAME_TAKEN', 'Another profile has this name')
    if (error instanceof AgentModelProfileConflictError)
      return refuse(
        resolution,
        'AGENT_MODEL_PROFILE_CONFLICT',
        'Profile changed; refresh and retry'
      )
    if (error instanceof AgentModelProfileLimitError)
      return refuse(resolution, 'AGENT_MODEL_PROFILE_LIMIT', 'Too many profiles')
    return new WorkspaceRouteUnavailable()
  })

const body = <A>(request: Request, parse: (value: unknown) => A | undefined) =>
  Effect.tryPromise({
    try: async () => parse(await readJsonRequest(request, BODY_LIMIT)),
    catch: () => new WorkspaceRouteInvalidRequest(),
  }).pipe(
    Effect.flatMap((parsed) =>
      parsed === undefined
        ? Effect.fail(new WorkspaceRouteInvalidRequest())
        : Effect.succeed(parsed)
    )
  )

type Database = Parameters<typeof listAgentModelProfiles>[0]

function profilesProgram(
  request: Request,
  workspaceId: string,
  permission: 'workspace.read' | 'workspace.update',
  prepare: () => Effect.Effect<
    (
      database: Database,
      resolution: WorkspacePrincipalResolution
    ) => Promise<readonly AgentModelProfileRecord[]>,
    WorkspaceRouteFailure
  >,
  status = 200
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, permission, workspaceId)
      const run = yield* prepare()
      const requestDatabase = yield* RequestDatabase
      const database = yield* requestDatabase.client
      const profiles = yield* Effect.tryPromise({
        try: () => run(database, resolution),
        catch: failure(resolution),
      })
      return workspaceJsonResponse({ profiles }, resolution, request, { ...noStore, status })
    })
  )
}

const profileIdOf = (profileId: string): Effect.Effect<string, WorkspaceRouteUnavailable> =>
  UUID.test(profileId)
    ? Effect.succeed(profileId.toLowerCase())
    : Effect.fail(new WorkspaceRouteUnavailable())

export const agentModelProfileListProgram = (request: Request, workspaceId: string) =>
  profilesProgram(request, workspaceId, 'workspace.read', () =>
    Effect.succeed((database, resolution) =>
      listAgentModelProfiles(database, workspaceId, resolution.principal)
    )
  )

export const agentModelProfileCreateProgram = (request: Request, workspaceId: string) =>
  profilesProgram(
    request,
    workspaceId,
    'workspace.update',
    () =>
      body(request, (value) => parseAgentModelProfileInput(value)).pipe(
        Effect.map(
          (input) => (database: Database, resolution: WorkspacePrincipalResolution) =>
            createAgentModelProfile(database, workspaceId, resolution.principal, input)
        )
      ),
    201
  )

export const agentModelProfileUpdateProgram = (
  request: Request,
  workspaceId: string,
  profileId: string
) =>
  profilesProgram(request, workspaceId, 'workspace.update', () =>
    Effect.gen(function* () {
      const id = yield* profileIdOf(profileId)
      const input = yield* body(request, parseAgentModelProfileUpdate)
      return (database: Database, resolution: WorkspacePrincipalResolution) =>
        updateAgentModelProfile(database, workspaceId, resolution.principal, id, input)
    })
  )

export const agentModelProfileDeleteProgram = (
  request: Request,
  workspaceId: string,
  profileId: string
) =>
  profilesProgram(request, workspaceId, 'workspace.update', () =>
    profileIdOf(profileId).pipe(
      Effect.map(
        (id) => (database: Database, resolution: WorkspacePrincipalResolution) =>
          deleteAgentModelProfile(database, workspaceId, resolution.principal, id)
      )
    )
  )

/** Picks the profile one Agent runs with; answers the Agent. */
export function agentModelProfilePickProgram(
  request: Request,
  params: Readonly<{ workspaceId: string; agentId: string }>
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.update', params.workspaceId)
      yield* admitPathId(parseAgentId, params.agentId)
      if (!UUID.test(params.agentId)) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const modelProfileId = yield* body(request, parseAgentModelProfilePick)
      const requestDatabase = yield* RequestDatabase
      const database = yield* requestDatabase.client
      const agent = yield* Effect.tryPromise({
        try: () =>
          setAgentModelProfile(
            database,
            params.workspaceId,
            params.agentId,
            resolution.principal,
            modelProfileId
          ),
        catch: failure(resolution),
      })
      const now = yield* Clock.currentTimeMillis
      const [checked] = withAgentProfileAvailability([agent], now)
      return workspaceJsonResponse({ agent: checked! }, resolution, request, noStore)
    })
  )
}
