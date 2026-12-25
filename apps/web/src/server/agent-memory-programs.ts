// An Agent's memory of one person in a signed-in workspace (adea#440): their facts and the proposals
// waiting for their review, the same routes a desktop serves for its own agents. Every text is
// sealed by the person's session under the workspace content key; Adea checks the seal's binding and
// stores it, and never opens one. Only the person reads or changes their own rows.
import { parseAgentId } from '@adea-ai/types'
import {
  AgentMemoryConflictError,
  AgentMemoryLimitError,
  AgentMemoryUnavailableError,
  editAgentMemory,
  forgetAgentMemory,
  parseSealedAgentMemoryText,
  proposeAgentMemory,
  readAgentMemory,
  resetAgentMemory,
  reviewAgentMemory,
  saveAgentMemory,
  type AgentMemoryRow,
  type AgentMemoryView,
  type SealedAgentMemoryText,
} from '@adea-ai/db'
import { Effect } from 'effect'
import { provideRequestDatabase } from './database'
import { RequestDatabase } from './effect/database'
import { storeRefusal, WorkspaceRouteRefusal } from './effect/error-catalogue'
import type { RequestAuthority } from './effect/request-authority'
import {
  admitPathId,
  admitWorkspaceRoute,
  type WorkspaceRouteFailure,
  WorkspaceRouteInvalidRequest,
  WorkspaceRouteUnavailable,
} from './effect/workspace-route'
import { readJsonRequest } from './bounded-request-body'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { workspaceJsonResponse } from './workspace-response'

type Params = Readonly<{ workspaceId: string; agentId: string }>

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const BODY_LIMIT = 64 * 1024
/** A turn files at most this many proposals at once (the machine records at most 5 per turn). */
const PROPOSALS_PER_REQUEST = 5

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const exactKeys = (value: Record<string, unknown>, required: string[], optional: string[] = []) =>
  required.every((key) => key in value) &&
  Object.keys(value).every((key) => required.includes(key) || optional.includes(key))
const revisionOf = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 ? value : undefined

/** One sealed text the session bound to the id it chose for the row. */
function sealedEntry(
  value: unknown
): { id: string; textSealed: SealedAgentMemoryText } | undefined {
  if (!record(value) || !exactKeys(value, ['id', 'textSealed'])) return undefined
  if (typeof value.id !== 'string' || !UUID.test(value.id)) return undefined
  const textSealed = parseSealedAgentMemoryText(value.textSealed, value.id)
  return textSealed ? { id: value.id.toLowerCase(), textSealed } : undefined
}

type AgentMemorySaveRequest =
  | Readonly<{ kind: 'manual'; id: string; textSealed: SealedAgentMemoryText }>
  | Readonly<{
      kind: 'proposals'
      intentId: string
      proposals: readonly Readonly<{ key: string; id: string; textSealed: SealedAgentMemoryText }>[]
    }>

/** A fact the person typed (`{ id, textSealed }`), or a turn's proposals for their review. */
export function parseAgentMemorySave(value: unknown): AgentMemorySaveRequest | undefined {
  if (!record(value)) return undefined
  if ('proposals' in value) {
    if (!exactKeys(value, ['intentId', 'proposals'])) return undefined
    if (typeof value.intentId !== 'string' || !UUID.test(value.intentId)) return undefined
    if (
      !Array.isArray(value.proposals) ||
      value.proposals.length < 1 ||
      value.proposals.length > PROPOSALS_PER_REQUEST
    )
      return undefined
    const proposals: { key: string; id: string; textSealed: SealedAgentMemoryText }[] = []
    for (const proposal of value.proposals) {
      if (!record(proposal) || !exactKeys(proposal, ['key', 'id', 'textSealed'])) return undefined
      if (
        typeof proposal.key !== 'string' ||
        !/^[\x21-\x7e]{1,128}$/.test(proposal.key) ||
        proposals.some((kept) => kept.key === proposal.key)
      )
        return undefined
      const entry = sealedEntry({ id: proposal.id, textSealed: proposal.textSealed })
      if (!entry) return undefined
      proposals.push({ key: proposal.key, ...entry })
    }
    return { kind: 'proposals', intentId: value.intentId.toLowerCase(), proposals }
  }
  const entry = sealedEntry(value)
  return entry ? { kind: 'manual', ...entry } : undefined
}

export type AgentMemoryReviewRequest =
  | Readonly<{ decision: 'accept'; expectedRevision: number; textSealed?: SealedAgentMemoryText }>
  | Readonly<{ decision: 'reject'; expectedRevision: number }>

/** Accept (as reviewed, or with the person's sealed edit) or reject, at the revision they saw. */
export function parseAgentMemoryReview(
  value: unknown,
  entryId: string
): AgentMemoryReviewRequest | undefined {
  if (!record(value)) return undefined
  const expectedRevision = revisionOf(value.expectedRevision)
  if (expectedRevision === undefined) return undefined
  if (value.decision === 'reject')
    return exactKeys(value, ['decision', 'expectedRevision'])
      ? { decision: 'reject', expectedRevision }
      : undefined
  if (
    value.decision !== 'accept' ||
    !exactKeys(value, ['decision', 'expectedRevision'], ['textSealed'])
  )
    return undefined
  if (value.textSealed === undefined) return { decision: 'accept', expectedRevision }
  const textSealed = parseSealedAgentMemoryText(value.textSealed, entryId)
  return textSealed ? { decision: 'accept', expectedRevision, textSealed } : undefined
}

/** An edit of one fact at the revision the person saw. */
export function parseAgentMemoryEdit(
  value: unknown,
  entryId: string
): Readonly<{ textSealed: SealedAgentMemoryText; expectedRevision: number }> | undefined {
  if (!record(value) || !exactKeys(value, ['textSealed', 'expectedRevision'])) return undefined
  const expectedRevision = revisionOf(value.expectedRevision)
  const textSealed = parseSealedAgentMemoryText(value.textSealed, entryId)
  return expectedRevision !== undefined && textSealed ? { textSealed, expectedRevision } : undefined
}

/** The rows as the client reads them: each sealed text with where it came from. */
export function agentMemoryPayload(agentId: string, view: AgentMemoryView) {
  const entry = (row: AgentMemoryRow) => ({
    id: row.id,
    agentId,
    textSealed: row.textSealed,
    status: row.status,
    revision: row.revision,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    source: row.source,
  })
  return { memory: view.memory.map(entry), proposals: view.proposals.map(entry) }
}

const refusal = (
  resolution: WorkspacePrincipalResolution,
  status: number,
  code: string,
  message: string
) =>
  new WorkspaceRouteRefusal({
    resolution,
    status,
    body: { code, message },
    headers: { 'cache-control': 'private, no-store' },
  })

/** The store's refusals in the family's words; anything else is unavailable. */
const storeFailure = (resolution: WorkspacePrincipalResolution) =>
  storeRefusal((error) =>
    error instanceof AgentMemoryConflictError
      ? refusal(resolution, 409, 'AGENT_MEMORY_CONFLICT', 'Memory changed; refresh and retry')
      : error instanceof AgentMemoryLimitError
        ? refusal(resolution, 409, 'AGENT_MEMORY_FULL', 'Memory is full')
        : error instanceof AgentMemoryUnavailableError
          ? new WorkspaceRouteUnavailable()
          : new WorkspaceRouteUnavailable()
  )

type Operation = (
  database: Parameters<typeof readAgentMemory>[0],
  scope: Parameters<typeof readAgentMemory>[1],
  request: Request
) => Promise<AgentMemoryView | Response>

/**
 * One memory route: workspace read access (the rows are the person's own), the Agent's id, then
 * the operation against this person's rows, answered with their whole memory of that Agent.
 */
function memoryProgram(
  request: Request,
  params: Params,
  operation: (
    resolution: WorkspacePrincipalResolution
  ) => Effect.Effect<Operation, WorkspaceRouteFailure>
): Effect.Effect<Response, WorkspaceRouteFailure, RequestAuthority> {
  return provideRequestDatabase(
    Effect.gen(function* () {
      const resolution = yield* admitWorkspaceRoute(request, 'workspace.read', params.workspaceId)
      yield* admitPathId(parseAgentId, params.agentId)
      if (!UUID.test(params.agentId)) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const run = yield* operation(resolution)
      const requestDatabase = yield* RequestDatabase
      const database = yield* requestDatabase.client
      const scope = {
        workspaceId: params.workspaceId,
        agentId: params.agentId,
        principal: resolution.principal,
      }
      const answered = yield* Effect.tryPromise({
        try: () => run(database, scope, request),
        catch: storeFailure(resolution),
      })
      if (answered instanceof Response) return answered
      return workspaceJsonResponse(
        agentMemoryPayload(params.agentId, answered),
        resolution,
        request,
        {
          headers: { 'cache-control': 'private, no-store' },
        }
      )
    })
  )
}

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

const entryIdOf = (entryId: string) =>
  UUID.test(entryId)
    ? Effect.succeed(entryId.toLowerCase())
    : Effect.fail(new WorkspaceRouteUnavailable())

export const agentMemoryReadProgram = (request: Request, params: Params) =>
  memoryProgram(request, params, () =>
    Effect.succeed((database, scope) => readAgentMemory(database, scope))
  )

export const agentMemorySaveProgram = (request: Request, params: Params) =>
  memoryProgram(request, params, (resolution) =>
    Effect.gen(function* () {
      const input = yield* body(request, parseAgentMemorySave)
      if (input.kind === 'proposals')
        return (async (database, scope) => {
          const filed = await proposeAgentMemory(database, scope, input)
          return workspaceJsonResponse({ filed }, resolution, request, {
            headers: { 'cache-control': 'private, no-store' },
          })
        }) satisfies Operation
      const key = request.headers.get('idempotency-key')
      if (!key || !key.trim() || key.length > 128)
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      return ((database, scope) =>
        saveAgentMemory(database, scope, { ...input, key })) satisfies Operation
    })
  )

export const agentMemoryEditProgram = (request: Request, params: Params, entryId: string) =>
  memoryProgram(request, params, () =>
    Effect.gen(function* () {
      const id = yield* entryIdOf(entryId)
      const input = yield* body(request, (value) => parseAgentMemoryEdit(value, id))
      return ((database, scope) => editAgentMemory(database, scope, id, input)) satisfies Operation
    })
  )

export const agentMemoryForgetProgram = (request: Request, params: Params, entryId: string) =>
  memoryProgram(request, params, () =>
    Effect.gen(function* () {
      const id = yield* entryIdOf(entryId)
      return ((database, scope) => forgetAgentMemory(database, scope, id)) satisfies Operation
    })
  )

export const agentMemoryReviewProgram = (request: Request, params: Params, entryId: string) =>
  memoryProgram(request, params, () =>
    Effect.gen(function* () {
      const id = yield* entryIdOf(entryId)
      const input = yield* body(request, (value) => parseAgentMemoryReview(value, id))
      return ((database, scope) =>
        reviewAgentMemory(database, scope, id, input)) satisfies Operation
    })
  )

export const agentMemoryResetProgram = (request: Request, params: Params) =>
  memoryProgram(request, params, () =>
    Effect.gen(function* () {
      yield* body(request, (value) =>
        record(value) && exactKeys(value, ['scope']) && value.scope === 'agent' ? true : undefined
      )
      return ((database, scope) => resetAgentMemory(database, scope)) satisfies Operation
    })
  )
