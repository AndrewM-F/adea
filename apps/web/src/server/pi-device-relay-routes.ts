import 'server-only'
import type { AgentHqDatabase } from '@adea-ai/db'
import {
  admittedToAnyGroup,
  controlPlaneScopeIds,
  findWorkspaceMembershipAndScope,
  groupMemberLeadTurn,
  holdsRuntimeInvoke,
  runtimeNodeIdsOwnedBy,
  runtimeNodeOwner,
  resolveDesktopSessionWithMembershipAndScope,
  retainLeadPublicationRefusal,
  listReadableNames,
  listRuntimeNodesForUser,
  resealNames,
  type WorkspaceAuthorizationRecord,
  readLeadTurnRuntime,
  readLeadTurnStatusRecord,
  relayMachineOf,
  withCurrentLeadTurnProduct,
} from '@adea-ai/db'
import {
  isPiRelaySenderKeyId,
  isPiRelayDeviceDenialSignature,
  isBackgroundAgentRef,
  isPiDeviceOctyHostChoice,
  parsePiDeviceBackgroundChange,
  parsePiDeviceBackgroundHold,
  parsePiDeviceOctyHost,
  parsePiDeviceRelayPresence,
  parsePiRelaySessionApproval,
  parsePiRelaySessionApprovalRequest,
  verifyPiRelayDeviceDenial,
  RELAY_APPROVALS_PERSON_LIMIT_CODE,
  PI_DEVICE_RELAY_MAX_ENVELOPE,
  PI_DEVICE_RELAY_INTENT_LIFETIME_MS,
  type PiDeviceRelayQueuedResult,
} from '@adea-ai/types/pi-device-relay'
import { READABLE_NAMES_PAGE, type ResealedNames } from '@adea-ai/types'
import { keyringManagers } from '@adea-ai/runtime-gateway-protocol/device-relay'
import { Cause, Data, Effect, Exit } from 'effect'
import { readBoundedRequestBytesEffect, readBoundedTextEffect } from './bounded-request-body'
import { readRelayAccess, rememberRelayAccess, relayAccessCacheKey } from './relay-access-cache'
import { provideRequestDatabase } from './database'
import { absentUnlessTemporary } from './database-failure'
import { desktopSessionCompanion } from './desktop-session-companion'
import { guardDesktopWorkspaceRequest } from './desktop-workspace'
import { runRequest, runWriteRequest, settledStep } from './effect/boundary'
import { runEffectPromise } from './effect/promise-boundary'
import { RequestAuthority } from './effect/request-authority'
import { RuntimeConfig, type RuntimeEnvironment } from './effect/runtime-config'
import { RequestDatabase, requestDatabaseOpener } from './effect/database'
import {
  type WorkspaceRouteGuardRefused,
  WorkspaceRouteInvalidRequest,
  type WorkspaceRouteUnauthenticated,
  WorkspaceRouteUnavailable,
} from './effect/workspace-route'
import { admitMachineRoute } from './group-member-machine-route'
import { leadIntentEvidence, readFenceEnvelope } from './lead-product-reader'
import { leadTurnDependencies } from './lead-turn-composition'
import { createLeadTurnProductEffect } from './lead-turn-product'
import { notifyAfterResponse, notifyLeadTurn } from './push/notify'
import { leadTurnChildrenQuery } from './lead-turn-children'
import {
  attestedLeadAnswersEffect,
  relayedLeadCall,
  publicationRefusalFromAnswer,
} from './lead-turn-relay'
import {
  relayApprovers,
  relayOwnMachinesReady,
  relaySealedNamesReady,
  relayKeyringAnchor,
  verifiedRelayKeyring,
  verifiedStoredRelayKeyring,
} from './pi-device-relay-primary'
import {
  publishRelayKeyringEffect,
  RELAY_KEYRING_GUARD_HEADER,
  RELAY_KEYRING_STALE,
  relayEnvelopeEffect,
  relayObjectResponseEffect,
  type RelayNamespace,
} from './pi-device-relay'
import { workerBindings } from './worker-bindings'
import { authorizeWorkspaceEffect, type WorkspaceMembership } from './workspace-authorization'
import { takeWorkspaceAccess } from './workspace-access-read'
import type { WorkspacePrincipalResolution } from './workspace-principal'
import { resolveWorkspacePrincipalAtEdgeEffect } from './workspace-principal-edge'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from './workspace-response'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const REQUEST_ID = /^[0-9a-f]{32}$/
const USER_PRINCIPAL = /^user:[A-Za-z0-9_-]{1,128}$/
const UTF8_DECODER = new TextDecoder()
const UTF8_ENCODER = new TextEncoder()
export type RelayRouteDependencies = Readonly<{
  namespace?: RelayNamespace | undefined
}>
/**
 * The relay routes' expected failures (adea#286). Each is answered by {@link relayFailureResponse},
 * the one HTTP mapping of this module. Shared admission failures come from `workspace-route.ts`.
 */
/** The relay access check refused the request; the response it built is the answer. */
class RelayAccessRefused extends Data.TaggedError('RelayAccessRefused')<{
  readonly response: Response
}> {}
/**
 * The worker has no relay binding, so no workspace here has a keyring: 503 `relay_not_configured`
 * to a client that asks what its machines can do.
 */
class RelayNotConfigured extends Data.TaggedError('RelayNotConfigured')<{}> {}
/** The worker has no relay binding, or the relay object did not answer 200 or 204: 503. */
class RelayServiceUnavailable extends Data.TaggedError('RelayServiceUnavailable')<{}> {}
/**
 * A machine's attested publication refusal was retained while the publication unwound: 409
 * PUBLICATION_WITHHELD. The response carries no state the refusal did not name.
 */
class RelayPublicationWithheld extends Data.TaggedError('RelayPublicationWithheld')<{
  readonly resolution: WorkspacePrincipalResolution
}> {}
export type RelayFailure =
  | RelayAccessRefused
  | RelayNotConfigured
  | RelayServiceUnavailable
  | RelayPublicationWithheld
  | WorkspaceRouteGuardRefused
  | WorkspaceRouteUnauthenticated
  | WorkspaceRouteUnavailable
  | WorkspaceRouteInvalidRequest
/** The one HTTP mapping of the relay routes' failures. */
function relayFailureResponse(error: RelayFailure, request: Request): Response {
  // oxlint-disable-next-line no-underscore-dangle -- Data.TaggedError's own discriminant
  switch (error._tag) {
    case 'RelayAccessRefused':
      return error.response
    case 'WorkspaceRouteGuardRefused':
      return error.response
    case 'WorkspaceRouteUnauthenticated':
      return workspaceUnavailableResponse(request, 401)
    case 'WorkspaceRouteUnavailable':
      return workspaceUnavailableResponse(request)
    case 'RelayNotConfigured':
      return workspaceUnavailableResponse(request, 503, 'relay_not_configured')
    case 'RelayServiceUnavailable':
      return workspaceUnavailableResponse(request, 503)
    case 'WorkspaceRouteInvalidRequest':
      return workspaceInvalidRequestResponse(request)
    case 'RelayPublicationWithheld':
      return workspaceJsonResponse(
        { code: 'PUBLICATION_WITHHELD', retained: true },
        error.resolution,
        request,
        { status: 409, headers: { 'cache-control': 'private, no-store' } }
      )
  }
}
/** The routing fields of a sealed envelope or keyring. Nothing else in it is read. */
function routingFields(text: string): Readonly<Record<string, unknown>> | null {
  try {
    const value: unknown = JSON.parse(text)
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}
/**
 * Keyring JSON is parsed repeatedly by the polled keyring, revisions and approver routes. The
 * object is only read (and frozen here), so the isolate keeps a bounded share of the most recent
 * keyring texts: a repeated poll with the same unchanged text parses nothing. Keyrings hold public
 * keys and signatures only, and an entry is keyed by its exact text, so no two revisions or
 * workspaces share an answer.
 */
const KEYRING_FIELDS_CACHE_MAX_ENTRIES = 128
const KEYRING_FIELDS_CACHE_MAX_CHARS = 2 * 1024 * 1024
const KEYRING_FIELDS_CACHE_MAX_ENTRY_CHARS = 512 * 1024
type CachedKeyringFields = Readonly<{
  fields: Readonly<Record<string, unknown>>
  chars: number
}>
const keyringFieldsCache = new Map<string, CachedKeyringFields>()
let keyringFieldsChars = 0
function keyringFields(text: string): Readonly<Record<string, unknown>> | null {
  const cached = keyringFieldsCache.get(text)
  if (cached) return cached.fields
  const fields = routingFields(text)
  if (!fields || text.length > KEYRING_FIELDS_CACHE_MAX_ENTRY_CHARS) return fields
  const frozen = Object.freeze(fields)
  while (
    keyringFieldsCache.size >= KEYRING_FIELDS_CACHE_MAX_ENTRIES ||
    keyringFieldsChars + text.length > KEYRING_FIELDS_CACHE_MAX_CHARS
  ) {
    const oldest = keyringFieldsCache.keys().next().value
    if (oldest === undefined) break
    keyringFieldsChars -= keyringFieldsCache.get(oldest)!.chars
    keyringFieldsCache.delete(oldest)
  }
  if (text.length <= KEYRING_FIELDS_CACHE_MAX_CHARS) {
    keyringFieldsCache.set(text, { fields: frozen, chars: text.length })
    keyringFieldsChars += text.length
  }
  return frozen
}
/** The revision of a keyring already parsed by {@link routingFields}, 0 when it names none. */
function keyringRevisionOf(fields: Readonly<Record<string, unknown>> | null): number {
  const revision = fields?.revision
  return typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0
    ? revision
    : 0
}
/** Forgets the route's pure parse caches; for tests. */
export function forgetRelayRouteCaches() {
  keyringFieldsCache.clear()
  keyringFieldsChars = 0
  conversationRefs.clear()
}
function readBodyEffect(request: Request): Effect.Effect<string | null> {
  return readBoundedTextEffect(request, PI_DEVICE_RELAY_MAX_ENVELOPE).pipe(
    Effect.map((text) => text || null),
    Effect.catch(() => Effect.succeed(null))
  )
}
/** The relay binding of the request: a test's injected namespace, else the worker's. */
const relayNamespace = (dependencies: RelayRouteDependencies) =>
  Effect.suspend(() => {
    const namespace = dependencies.namespace ?? workerBindings()?.PI_DEVICE_RELAY
    return namespace ? Effect.succeed(namespace) : Effect.fail(new RelayServiceUnavailable())
  })
/**
 * Carries one sealed command from a signed-in session to one of the workspace's machines and
 * returns that machine's answer unchanged: a sealed result only the sender can open, or the Pi
 * host's rejection code. The worker checks that the session may run work in the workspace and
 * that the envelope names this workspace and this machine; it cannot read the command.
 */
export const handlePiDeviceRelayEnvelopeProgram = (
  request: Request,
  params: Readonly<{
    workspaceId: string
    runtimeNodeId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Effect.Effect<Response, RelayFailure, RequestAuthority | RequestDatabase> =>
  Effect.scoped(
    Effect.gen(function* () {
      const pathIsValid = UUID.test(params.workspaceId) && UUID.test(params.runtimeNodeId)
      const admitted = yield* admitMachineRoute(request, params.workspaceId, pathIsValid)
      const { resolution } = admitted
      const namespace = yield* relayNamespace(dependencies)
      const envelope = yield* readBodyEffect(request)
      const fields = envelope === null ? null : routingFields(envelope)
      if (envelope === null || !fields)
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const database = yield* (yield* RequestDatabase).client
      const scope =
        admitted.scope ??
        (yield* Effect.promise(() =>
          controlPlaneScopeIds(database, { workspaceId: params.workspaceId })
        ))
      // A node the store no longer has is the same answer as one that was never paired.
      const node = yield* Effect.promise(() =>
        relayMachineOf(database, params.workspaceId, params.runtimeNodeId)
      )
      if (!node) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const reachable = yield* Effect.promise(() =>
        relayMachineAllowed(
          database,
          { resolution, ...(admitted.groupScoped ? { groupScoped: true as const } : {}) },
          params.workspaceId,
          node.owner
        )
      )
      if (!reachable) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const targetDeviceId = node.deviceId
      if (
        !scope ||
        !targetDeviceId ||
        node.pairingState !== 'paired' ||
        fields.workspaceId !== scope.workspaceId ||
        fields.targetDeviceId !== targetDeviceId
      )
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      // The session chooses whether a command waits for an offline machine; nothing is ever moved.
      const query = yield* Effect.sync(() => new URL(request.url).searchParams)
      const queue = query.get('queue') === '1'
      // `?keyring=<revision>`: the session sealed under the keyring it already had, so the relay
      // sends the command only while that is still the newest one.
      const sealedUnder = query.get('keyring')
      if (sealedUnder !== null && !/^[1-9]\d{0,11}$/.test(sealedUnder))
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const wait = query.get('wait')
      if (wait !== null && wait !== 'long')
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const outcome = yield* relayEnvelopeEffect(namespace, scope.workspaceId, {
        targetDeviceId,
        principalId: `user:${resolution.principal.userId}`,
        envelope,
        queue,
        ...(wait === null ? {} : { long: true }),
        ...(sealedUnder === null ? {} : { keyringRevision: Number(sealedUnder) }),
      }).pipe(
        Effect.map((value) => ({ value })),
        Effect.catchDefect((error) => {
          if (!(error instanceof Error) || error.message !== 'PI_DEVICE_RELAY_UNAVAILABLE')
            return Effect.die(error)
          // The machine was sent the envelope but no answer came back (its socket dropped or it
          // timed out), so it may have run the command. The session resends the same envelope,
          // which the machine's replay store answers without running it again.
          return Effect.succeed(null)
        })
      )
      if (outcome === null)
        return workspaceJsonResponse({ code: 'RELAY_UNAVAILABLE' }, resolution, request, {
          status: 502,
        })
      const answer = outcome.value
      if (answer.kind === 'answered') return relayAnswer(answer, resolution, request)
      if (answer.kind === 'keyring_stale')
        return workspaceJsonResponse({ code: RELAY_KEYRING_STALE }, resolution, request, {
          status: 409,
        })
      if (answer.kind === 'queued')
        return workspaceJsonResponse(
          { code: 'RELAY_DEVICE_OFFLINE', queued: true, expiresAt: answer.expiresAt },
          resolution,
          request,
          { status: 202 }
        )
      return workspaceJsonResponse(
        {
          code: 'RELAY_DEVICE_OFFLINE',
          queued: false,
          ...(answer.kind === 'not_queued' ? { reason: answer.code } : {}),
        },
        resolution,
        request,
        { status: 409 }
      )
    })
  )
export function handlePiDeviceRelayEnvelope(
  request: Request,
  params: Readonly<{
    workspaceId: string
    runtimeNodeId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  return runWriteRequest(
    provideRequestDatabase(handlePiDeviceRelayEnvelopeProgram(request, params, dependencies)),
    { request, mapping: (error) => relayFailureResponse(error, request) }
  )
}
/**
 * Which of the workspace's machines hold their relay socket now, and when each was last seen.
 * Web and mobile show it so a person sees that a machine is offline before choosing it.
 */
export const handlePiDeviceRelayPresenceProgram = (
  request: Request,
  params: Readonly<{
    workspaceId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const access = yield* relayAccessRoute(
        request,
        params.workspaceId,
        dependencies,
        'workspace.read',
        undefined,
        { cacheable: true }
      )
      const listed = yield* relayObjectResponseEffect(
        access.namespace,
        access.workspaceId,
        '/presence'
      )
      if (listed.status !== 200) return yield* Effect.fail(new RelayServiceUnavailable())
      return workspaceJsonResponse(
        yield* settledStep(() => listed.json()),
        access.resolution,
        request,
        { headers: { 'cache-control': 'private, no-store' } }
      )
    })
  )
export function handlePiDeviceRelayPresence(
  request: Request,
  params: Readonly<{
    workspaceId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  return runRequest(
    provideRequestDatabase(handlePiDeviceRelayPresenceProgram(request, params, dependencies)),
    { request, mapping: (error) => relayFailureResponse(error, request) }
  )
}
/**
 * Which of the workspace's machines runs Octy (GET), or a new choice (PUT `{ host }`): one paired
 * machine's relay id, `off`, or null for the workspace's first machine. Every member reads it, so
 * each session sends Octy's turns to the same machine; only a member who manages the workspace
 * changes it, and only to a machine the workspace has paired.
 */
export const handlePiDeviceRelayOctyHostProgram = (
  request: Request,
  params: Readonly<{
    workspaceId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const access = yield* relayAccessRoute(
        request,
        params.workspaceId,
        dependencies,
        'workspace.read',
        undefined,
        { cacheable: request.method === 'GET' }
      )
      const noStore = { headers: { 'cache-control': 'private, no-store' } }
      if (request.method !== 'PUT') {
        const stored = yield* relayObjectResponseEffect(
          access.namespace,
          access.workspaceId,
          '/octy-host'
        )
        if (stored.status !== 200) return yield* Effect.fail(new RelayServiceUnavailable())
        const choice = parsePiDeviceOctyHost(yield* settledStep(() => stored.json()))
        if (!choice) return yield* Effect.fail(new RelayServiceUnavailable())
        return workspaceJsonResponse(choice, access.resolution, request, noStore)
      }
      if (!(yield* managesWorkspaceEffect(access, params.workspaceId)))
        return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const body = yield* readBoundedRequestBytesEffect(request, 256)
      const asked = body ? routingFields(UTF8_DECODER.decode(body)) : null
      const host = asked?.host
      if (!asked || !isPiDeviceOctyHostChoice(host))
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      if (host !== null && host !== 'off') {
        const database = yield* (yield* RequestDatabase).client
        const nodes = yield* Effect.promise(() =>
          listRuntimeNodesForUser(database, params.workspaceId, { withKeys: false })
        )
        const paired = nodes.some(
          (node) => node.pairingState === 'paired' && node.controlPlaneRuntimeNodeRefId === host
        )
        if (!paired) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      }
      const saved = yield* relayObjectResponseEffect(
        access.namespace,
        access.workspaceId,
        '/octy-host',
        {
          method: 'PUT',
          body: JSON.stringify({ host }),
        }
      )
      if (saved.status !== 200) return yield* Effect.fail(new RelayServiceUnavailable())
      const choice = parsePiDeviceOctyHost(yield* settledStep(() => saved.json()))
      if (!choice) return yield* Effect.fail(new RelayServiceUnavailable())
      return workspaceJsonResponse(choice, access.resolution, request, noStore)
    })
  )
export function handlePiDeviceRelayOctyHost(
  request: Request,
  params: Readonly<{
    workspaceId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const program = provideRequestDatabase(
    handlePiDeviceRelayOctyHostProgram(request, params, dependencies)
  )
  const mapping = (error: RelayFailure) => relayFailureResponse(error, request)
  return request.method === 'PUT'
    ? runWriteRequest(program, { request, mapping })
    : runRequest(program, { request, mapping })
}
/**
 * Whether one agent's background work is on across the workspace (adea#442): GET `?agent=`, or a
 * pause or resume (PUT `{ agentId, state, expectedRevision }`). Every member reads it, so each
 * machine holds the same work; only a member who manages the workspace changes it. A change
 * decided against an older revision is refused with 409.
 */
export const handlePiDeviceRelayBackgroundProgram = (
  request: Request,
  params: Readonly<{ workspaceId: string }>,
  dependencies: RelayRouteDependencies = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const access = yield* relayAccessRoute(
        request,
        params.workspaceId,
        dependencies,
        'workspace.read',
        undefined,
        { cacheable: request.method === 'GET' }
      )
      const noStore = { headers: { 'cache-control': 'private, no-store' } }
      let answer: Response
      if (request.method === 'PUT') {
        if (!(yield* managesWorkspaceEffect(access, params.workspaceId)))
          return yield* Effect.fail(new WorkspaceRouteUnavailable())
        const body = yield* readBoundedRequestBytesEffect(request, 512)
        const change = body
          ? parsePiDeviceBackgroundChange(routingFields(UTF8_DECODER.decode(body)))
          : null
        if (!change) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        answer = yield* relayObjectResponseEffect(
          access.namespace,
          access.workspaceId,
          '/background',
          { method: 'PUT', body: JSON.stringify(change) }
        )
        if (answer.status === 409)
          return workspaceJsonResponse(
            { code: 'background_revision_conflict' },
            access.resolution,
            request,
            { ...noStore, status: 409 }
          )
      } else {
        const agentId = new URL(request.url).searchParams.get('agent')
        if (!isBackgroundAgentRef(agentId))
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        answer = yield* relayObjectResponseEffect(
          access.namespace,
          access.workspaceId,
          `/background?agent=${agentId}`
        )
      }
      if (answer.status !== 200) return yield* Effect.fail(new RelayServiceUnavailable())
      const hold = parsePiDeviceBackgroundHold(yield* settledStep(() => answer.json()))
      if (!hold) return yield* Effect.fail(new RelayServiceUnavailable())
      return workspaceJsonResponse(hold, access.resolution, request, noStore)
    })
  )
export function handlePiDeviceRelayBackground(
  request: Request,
  params: Readonly<{ workspaceId: string }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const program = provideRequestDatabase(
    handlePiDeviceRelayBackgroundProgram(request, params, dependencies)
  )
  const mapping = (error: RelayFailure) => relayFailureResponse(error, request)
  return request.method === 'PUT'
    ? runWriteRequest(program, { request, mapping })
    : runRequest(program, { request, mapping })
}
/**
 * The four reads a window polls for its machine picker, in one request (adea#292, Dec 21): the
 * stored keyring (as `relay/keyring` answers it with no query), the workspace's machines (as
 * `runtime-nodes` lists them, for the same member), the relay's presence (as `relay/presence`) and
 * the Octy host choice (as `relay/octy-host`). It is one principal resolution, one database
 * connection and one membership read instead of four of each, and one call to the relay object
 * (its `/machines`) in parallel with the machines read.
 *
 * `nodes` is null when this member may not list machines (no `runtime.invoke`, and not admitted
 * to a group); `presence` and `octyHost` are null when they do not parse, which the caller reads
 * as it read those routes failing. A relay that cannot answer fails the whole read, as the
 * keyring route does. The four routes stay for older clients.
 */
export const handlePiDeviceRelayMachinesProgram = (
  request: Request,
  params: Readonly<{
    workspaceId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const access = yield* relayAccessRoute(
        request,
        params.workspaceId,
        dependencies,
        'workspace.read',
        undefined,
        { cacheable: true }
      )
      // One call to the relay object answers its three reads, alongside the machines read.
      const [relay, nodes] = yield* Effect.all(
        [
          relayObjectResponseEffect(access.namespace, access.workspaceId, '/machines').pipe(
            Effect.flatMap((response) =>
              response.status === 200
                ? settledStep(async () => parsed(await response.text()))
                : Effect.succeed(null)
            )
          ),
          visibleMachinesEffect(access, params.workspaceId),
        ],
        { concurrency: 'unbounded' }
      )
      const read =
        relay !== null && typeof relay === 'object' ? (relay as Record<string, unknown>) : null
      if (!read || (read.keyring !== null && typeof read.keyring !== 'string'))
        return yield* Effect.fail(new RelayServiceUnavailable())
      const keyring = read.keyring === null ? null : keyringFields(read.keyring)
      if (read.keyring !== null && !keyring)
        return yield* Effect.fail(new RelayServiceUnavailable())
      const presence = parsePiDeviceRelayPresence(read.presence) ? read.presence : null
      const octyHost = parsePiDeviceOctyHost(read.octyHost)
      return workspaceJsonResponse(
        { keyring, nodes, presence: presence ?? null, octyHost: octyHost ?? null },
        access.resolution,
        request,
        { headers: { 'cache-control': 'private, no-store' } }
      )
    })
  )
/**
 * The workspace's machines as `runtime-nodes` lists them for this member, or null where that
 * route refuses: the same `runtime.invoke` check (from the membership the access check read), and
 * for a member without it, admission to a group, which limits them to machines they own (#388).
 */
function visibleMachinesEffect(access: RelayAccess, workspaceId: string) {
  return Effect.scoped(
    Effect.gen(function* () {
      const { principal } = access.resolution
      // The list below writes the record of this grant in its own statement.
      let decision: WorkspaceAuthorizationRecord | undefined
      const invoke = (yield* authorizeWorkspaceEffect(principal, 'runtime.invoke', workspaceId, {
        database: access.database,
        recordGrant: (record) => {
          decision = record
        },
        ...(access.membership !== undefined ? { membership: access.membership } : {}),
      })).allowed
      const groupScoped =
        !invoke &&
        (yield* settledStep(async () =>
          admittedToAnyGroup(access.database, workspaceId, principal.userId)
        ))
      if (!invoke && !groupScoped) return null
      // The picker shows no key, and the client drops them from the list: their query is skipped.
      const listed = yield* settledStep(async () =>
        listRuntimeNodesForUser(access.database, workspaceId, {
          ...(decision ? { decision } : {}),
          withKeys: false,
        })
      )
      const own = groupScoped
        ? yield* settledStep(async () =>
            runtimeNodeIdsOwnedBy(access.database, workspaceId, principal.userId)
          )
        : undefined
      const visible: Array<Omit<(typeof listed)[number], 'forgottenAt'>> = []
      for (const node of listed) {
        if (node.forgottenAt || (own && !own.has(node.id))) continue
        const { forgottenAt: _forgottenAt, ...kept } = node
        visible.push(kept)
      }
      return visible
    })
  )
}
export function handlePiDeviceRelayMachines(
  request: Request,
  params: Readonly<{
    workspaceId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  return runRequest(
    provideRequestDatabase(handlePiDeviceRelayMachinesProgram(request, params, dependencies)),
    { request, mapping: (error) => relayFailureResponse(error, request) }
  )
}
const COMMAND_ID = /^cmd_[A-Za-z0-9_-]{8,64}$/
/**
 * One of the member's queued commands (GET): still waiting for its machine, or that machine's
 * sealed answer, which only the sending session can open. DELETE withdraws a command still
 * waiting, so choosing another machine never leaves it to run later on the first.
 */
export const handlePiDeviceRelayQueuedProgram = (
  request: Request,
  params: Readonly<{
    workspaceId: string
    commandId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const access = yield* relayAccessRoute(request, params.workspaceId, dependencies)
      if (!COMMAND_ID.test(params.commandId))
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const path = `/queued?principal=${encodeURIComponent(access.principalId)}&command=${params.commandId}`
      if (request.method === 'DELETE') {
        const withdrawn = yield* relayObjectResponseEffect(
          access.namespace,
          access.workspaceId,
          path,
          { method: 'DELETE' }
        )
        if (withdrawn.status === 404) return yield* Effect.fail(new WorkspaceRouteUnavailable())
        if (withdrawn.status !== 204) return yield* Effect.fail(new RelayServiceUnavailable())
        return workspaceJsonResponse({ withdrawn: true }, access.resolution, request)
      }
      const read = yield* relayObjectResponseEffect(access.namespace, access.workspaceId, path)
      if (read.status === 404) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      if (read.status !== 200) return yield* Effect.fail(new RelayServiceUnavailable())
      const queued = (yield* settledStep(() => read.json())) as PiDeviceRelayQueuedResult
      return workspaceJsonResponse(
        queued.state === 'answered'
          ? {
              state: 'answered',
              deviceId: queued.deviceId,
              status: queued.status,
              result: parsed(queued.body),
            }
          : queued,
        access.resolution,
        request,
        { headers: { 'cache-control': 'private, no-store' } }
      )
    })
  )
export function handlePiDeviceRelayQueued(
  request: Request,
  params: Readonly<{
    workspaceId: string
    commandId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const program = provideRequestDatabase(
    handlePiDeviceRelayQueuedProgram(request, params, dependencies)
  )
  const mapping = (error: RelayFailure) => relayFailureResponse(error, request)
  return request.method === 'DELETE'
    ? runWriteRequest(program, { request, mapping })
    : runRequest(program, { request, mapping })
}
function parsed(body: string): unknown {
  try {
    return body === '' ? null : JSON.parse(body)
  } catch {
    return null
  }
}
export type RelayAccess = Readonly<{
  resolution: WorkspacePrincipalResolution
  /** The request's client the access check read through, for the checks that follow it. */
  database: AgentHqDatabase
  namespace: RelayNamespace
  /** The Control Plane workspace the relay object serves. */
  workspaceId: string
  /** The signed-in member, as the principal the manager devices approve keys for. */
  principalId: string
  /** The Adea workspace the access check authorized, which {@link membership} belongs to. */
  adeaWorkspaceId: string
  /**
   * The membership row this request's access check read, so a second permission check in the
   * same request (a manager listing every member's approvals) decides on the same read instead of
   * querying it again. It lives only as long as the request; nothing caches it across requests.
   * Undefined only for an access a caller built itself; the second check then reads it itself.
   */
  membership?: WorkspaceMembership
  /**
   * The member lacks `runtime.invoke` and was let through by the route's group-scoped check
   * (adea-ai/adea#388): they may drive only their own group turn, on a machine they own.
   */
  groupScoped?: true
}>
/**
 * The narrow way onto a `runtime.invoke` relay route for a workspace member who lacks it: the
 * route's own check that the request is about the member's own turn in a group they are admitted
 * to (see `group-member-relay.ts` in the database package). It runs only after the permission was
 * refused, and only for a member of the workspace.
 */
export type RelayGroupMemberCheck = (database: AgentHqDatabase, userId: string) => Promise<boolean>

/**
 * Checks that the signed-in member holds the permission, and finds its relay. Running work needs
 * `runtime.invoke`; reading the keyring, asking for approval and fetching one's own content key
 * wraps need only `workspace.read`, so every member can be approved to read sealed history.
 */
export function relayAccessEffect(
  request: Request,
  workspaceId: string,
  dependencies: RelayRouteDependencies,
  ports: Readonly<{
    openDatabase: () => AgentHqDatabase
    environment: RuntimeEnvironment
  }>,
  permission: 'runtime.invoke' | 'workspace.read' = 'runtime.invoke',
  groupMember?: RelayGroupMemberCheck,
  options: Readonly<{
    /**
     * A polled `workspace.read` GET that answers from the relay object alone: a desktop session's
     * allowed access may be kept in the isolate for a few seconds (`relay-access-cache.ts`).
     */
    cacheable?: boolean
  }> = {}
): Effect.Effect<Response | RelayAccess> {
  return Effect.scoped(
    Effect.gen(function* () {
      const { openDatabase, environment } = ports
      const rejected = guardDesktopWorkspaceRequest(request, environment)
      if (rejected) return rejected
      if (!UUID.test(workspaceId)) return workspaceUnavailableResponse(request)
      const cacheKey =
        options.cacheable && permission === 'workspace.read'
          ? yield* settledStep(() => relayAccessCacheKey(request, workspaceId))
          : null
      const kept = cacheKey ? readRelayAccess<KeptRelayAccess>(cacheKey) : undefined
      if (kept) {
        // Kept only once `workspace.read` allowed this membership and the scope was found, so the
        // same decision stands without asking again; the request's client is made only if a later
        // step of the route reads the database.
        const namespace = dependencies.namespace ?? workerBindings()?.PI_DEVICE_RELAY
        if (!namespace || !kept.scope) return workspaceUnavailableResponse(request, 503)
        const controlPlaneWorkspaceId = kept.scope.workspaceId
        let keptDatabase: AgentHqDatabase | undefined
        return {
          resolution: kept.resolution,
          get database() {
            return (keptDatabase ??= openDatabase())
          },
          namespace,
          workspaceId: controlPlaneWorkspaceId,
          principalId: `user:${kept.resolution.principal.userId}`,
          adeaWorkspaceId: workspaceId,
          membership: kept.membership,
        }
      }
      const database = openDatabase()
      let sessionExpiresAt: number | undefined
      // A desktop session is resolved in the same statement as the membership and scope below
      // (adea#292); the session is refused under the same condition as its own lookup.
      const auditGrant = permission === 'runtime.invoke' ? permission : undefined
      const companion = desktopSessionCompanion(async (db, lookup, allowedEmails) => {
        const read = await resolveDesktopSessionWithMembershipAndScope(
          db,
          lookup,
          workspaceId,
          // The grant is recorded by the same statement (`workspace-grant-audit.ts`).
          auditGrant ? { allowedEmails, permission: auditGrant } : undefined
        )
        sessionExpiresAt = read.session?.expiresAt
        return read
      })
      const resolution = yield* resolveWorkspacePrincipalAtEdgeEffect(request, {
        ...(auditGrant ? { auditGrant } : {}),
        database,
        desktopSessionRead: companion.desktopSessionRead,
        environment,
      })
      if (!resolution) return workspaceUnavailableResponse(request, 401)
      // One statement reads the membership this check and any later one in the same request decide
      // from, and the workspace's Control Plane scope from the same row (adea#292). They used to be
      // two reads of that row on every relay request. The permission is still checked first, and the
      // scope is used only once it allows. The session's own lookup already read them for this
      // principal; a resolver that did not (a test double, say) leaves them to be read here.
      const { auditedGrant, membership, scope } =
        companion.for(resolution.principal) ??
        takeWorkspaceAccess(resolution.principal, workspaceId) ??
        (yield* settledStep(async () =>
          findWorkspaceMembershipAndScope(database, workspaceId, resolution.principal)
        ))
      const allowed = (yield* authorizeWorkspaceEffect(
        resolution.principal,
        permission,
        workspaceId,
        {
          database,
          membership,
          ...(auditedGrant ? { auditedGrant } : {}),
        }
      )).allowed
      const groupScoped =
        !allowed &&
        permission === 'runtime.invoke' &&
        groupMember !== undefined &&
        membership !== null &&
        membership !== undefined &&
        (yield* settledStep(async () => groupMember(database, resolution.principal.userId)))
      if (!allowed && !groupScoped) return workspaceUnavailableResponse(request)
      const namespace = dependencies.namespace ?? workerBindings()?.PI_DEVICE_RELAY
      if (!namespace) return workspaceUnavailableResponse(request, 503)
      if (!scope) return workspaceUnavailableResponse(request)
      // Only an allowed access read from a desktop session in this request is kept.
      if (cacheKey && allowed && companion.for(resolution.principal))
        rememberRelayAccess<KeptRelayAccess>(
          cacheKey,
          { resolution, membership, scope },
          { sessionExpiresAt }
        )
      return {
        resolution,
        database,
        namespace,
        workspaceId: scope.workspaceId,
        principalId: `user:${resolution.principal.userId}`,
        adeaWorkspaceId: workspaceId,
        membership,
        ...(groupScoped ? { groupScoped: true as const } : {}),
      }
    })
  )
}
/** What a desktop session's allowed relay read access keeps in the isolate. */
type KeptRelayAccess = Readonly<{
  resolution: WorkspacePrincipalResolution
  membership: WorkspaceMembership
  scope: Awaited<ReturnType<typeof findWorkspaceMembershipAndScope>>['scope']
}>
/**
 * {@link relayAccess} inside a route program: a refusal it built becomes the route's answer, and
 * a failure it did not expect stays a defect. Both relay and device-sync programs use the native
 * access check; native callers can still use the Promise facade.
 */
const relayAccessRoute = (
  request: Request,
  workspaceId: string,
  dependencies: RelayRouteDependencies,
  permission: 'runtime.invoke' | 'workspace.read' = 'runtime.invoke',
  groupMember?: RelayGroupMemberCheck,
  options: Readonly<{ cacheable?: boolean }> = {}
) =>
  Effect.gen(function* () {
    const openDatabase = yield* provideRequestDatabase(requestDatabaseOpener)
    const { environment } = yield* RuntimeConfig
    return yield* relayAccessEffect(
      request,
      workspaceId,
      dependencies,
      { openDatabase, environment },
      permission,
      groupMember,
      options
    )
  }).pipe(
    Effect.flatMap((access) =>
      access instanceof Response
        ? Effect.fail(new RelayAccessRefused({ response: access }))
        : Effect.succeed(access)
    )
  )
/**
 * The stored keyring, verified against the workspace's anchor, with that anchor. The keyring is
 * null before the first one is published, or when the stored one does not verify.
 */
function storedRelayKeyringEffect(
  access: RelayAccess,
  nodes: Parameters<typeof relayKeyringAnchor>[0]
): Effect.Effect<{
  keyring: Awaited<ReturnType<typeof verifiedRelayKeyring>>
  anchor: ReturnType<typeof relayKeyringAnchor>
}> {
  return Effect.scoped(
    Effect.gen(function* () {
      const stored = yield* relayObjectResponseEffect(
        access.namespace,
        access.workspaceId,
        '/keyring'
      )
      const fields =
        stored.status === 200 ? keyringFields(yield* settledStep(async () => stored.text())) : null
      return yield* verifiedKeyringAndAnchorEffect(access, nodes, fields)
    })
  )
}
function verifiedKeyringAndAnchorEffect(
  access: RelayAccess,
  nodes: Parameters<typeof relayKeyringAnchor>[0],
  fields: Readonly<Record<string, unknown>> | null
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const anchor = relayKeyringAnchor(nodes, fields)
      return {
        keyring: fields
          ? yield* settledStep(async () =>
              verifiedStoredRelayKeyring(fields, anchor, access.workspaceId)
            )
          : null,
        anchor,
      }
    })
  )
}
/**
 * The devices that can approve a request in this workspace now, by name: every manager of the
 * verified keyring that is still paired. A machine or session waiting for approval shows them, so
 * its person knows where to look ("Approve on any of: MacBook Pro, omarchy"). `ownMachines` says a
 * plain member's own computer can be listed too (`relayOwnMachinesReady`), and `sealedNames` whether
 * the workspace's devices seal the names they write (`relaySealedNamesReady`). The keyring read
 * passes the keyring it already read (adea#324): reading it from the relay object a second time
 * cost a Durable Object round trip and a second parse on every waiting device's poll.
 */
function workspaceApproversEffect(
  access: RelayAccess,
  workspaceId: string,
  fields: Readonly<Record<string, unknown>> | null
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const nodes = yield* settledStep(async () =>
        listRuntimeNodesForUser(access.database, workspaceId)
      )
      const [{ keyring, anchor }, presence] = yield* Effect.all(
        [verifiedKeyringAndAnchorEffect(access, nodes, fields), relayPresenceEffect(access)],
        { concurrency: 'unbounded' }
      )
      return {
        approvers: relayApprovers(nodes, keyring, anchor, presence),
        ...(relayOwnMachinesReady(nodes, keyring) ? { ownMachines: true as const } : {}),
        // Null is "it cannot be told now": a keyring is stored that does not verify. Answering no
        // would have a device write a private name readable.
        sealedNames: fields && !keyring ? null : relaySealedNamesReady(nodes, keyring),
      }
    })
  )
}
/** Just `sealedNames`, without the presence round trip or approver scans readable-names discards. */
function workspaceSealedNamesEffect(
  access: RelayAccess,
  workspaceId: string,
  fields: Readonly<Record<string, unknown>> | null
) {
  return Effect.scoped(
    Effect.gen(function* () {
      const nodes = yield* settledStep(async () =>
        listRuntimeNodesForUser(access.database, workspaceId)
      )
      const { keyring } = yield* verifiedKeyringAndAnchorEffect(access, nodes, fields)
      return fields && !keyring ? null : relaySealedNamesReady(nodes, keyring)
    })
  )
}
const READABLE_NAMES_CURSOR =
  /^(?:channel|task|artifact):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
/** Ten records of a sealed title, objective and twenty checks each. */
const RESEALED_NAMES_MAX_BYTES = 2 * 1024 * 1024

/** A write's records by shape; whether each text is sealed for its record is the store's check. */
function resealedNames(body: Uint8Array | null): readonly ResealedNames[] | null {
  const records = body ? routingFields(UTF8_DECODER.decode(body))?.records : null
  if (!Array.isArray(records) || records.length === 0 || records.length > READABLE_NAMES_PAGE)
    return null
  return records.every(
    (record: Partial<ResealedNames> | null) =>
      typeof record === 'object' &&
      record !== null &&
      (record.kind === 'channel' || record.kind === 'task' || record.kind === 'artifact') &&
      typeof record.id === 'string' &&
      UUID.test(record.id) &&
      Number.isSafeInteger(record.version) &&
      (record.followUps === undefined ||
        (Array.isArray(record.followUps) &&
          record.followUps.every((entry) => typeof entry === 'object' && entry !== null)))
  )
    ? (records as readonly ResealedNames[])
    : null
}
/**
 * The names stored before the workspace sealed them. GET lists the readable ones this member may
 * change, a page at a time; POST puts them back sealed. Both are refused until every machine opens
 * sealed names: from then on the words are gone here, and only the workspace's key opens them.
 */
export const handlePiDeviceRelayReadableNamesProgram = (
  request: Request,
  params: Readonly<{ workspaceId: string }>,
  dependencies: RelayRouteDependencies = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const access = yield* relayAccessRoute(
        request,
        params.workspaceId,
        dependencies,
        'workspace.read'
      )
      const stored = yield* relayObjectResponseEffect(
        access.namespace,
        access.workspaceId,
        '/keyring'
      )
      if (stored.status !== 200 && stored.status !== 404)
        return yield* Effect.fail(new RelayServiceUnavailable())
      const fields =
        stored.status === 404 ? null : keyringFields(yield* settledStep(() => stored.text()))
      const sealedNames = yield* workspaceSealedNamesEffect(access, params.workspaceId, fields)
      if (sealedNames !== true) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const principal = access.resolution.principal
      if (request.method !== 'POST') {
        const after = new URL(request.url).searchParams.get('after')
        if (after !== null && !READABLE_NAMES_CURSOR.test(after))
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const page = yield* settledStep(() =>
          listReadableNames(access.database, params.workspaceId, principal, after)
        )
        return workspaceJsonResponse(page, access.resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      }
      const records = resealedNames(
        yield* readBoundedRequestBytesEffect(request, RESEALED_NAMES_MAX_BYTES)
      )
      if (!records) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const sealed = yield* settledStep(() =>
        resealNames(access.database, params.workspaceId, principal, records)
      )
      return workspaceJsonResponse({ sealed }, access.resolution, request)
    })
  )
export function handlePiDeviceRelayReadableNames(
  request: Request,
  params: Readonly<{ workspaceId: string }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const program = provideRequestDatabase(
    handlePiDeviceRelayReadableNamesProgram(request, params, dependencies)
  )
  const mapping = (error: RelayFailure) => relayFailureResponse(error, request)
  return request.method === 'POST'
    ? runWriteRequest(program, { request, mapping })
    : runRequest(program, { request, mapping })
}
/** The relay's presence list, or undefined when it cannot say (the approvers then carry none). */
function relayPresenceEffect(access: RelayAccess) {
  return Effect.scoped(
    Effect.gen(function* () {
      return yield* Effect.gen(function* () {
        const listed = yield* relayObjectResponseEffect(
          access.namespace,
          access.workspaceId,
          '/presence'
        )
        if (listed.status !== 200) return undefined
        return (
          parsePiDeviceRelayPresence(yield* settledStep(async () => listed.json())) ?? undefined
        )
      }).pipe(Effect.catchDefect(() => Effect.succeed(undefined)))
    })
  )
}
/** Whether the signed-in member manages the workspace, as the keyring owner does. */
function managesWorkspaceEffect(access: RelayAccess, workspaceId: string): Effect.Effect<boolean> {
  return Effect.scoped(
    Effect.gen(function* () {
      return (yield* authorizeWorkspaceEffect(
        access.resolution.principal,
        'workspace.update',
        workspaceId,
        {
          database: access.database,
          // The access check's read, when it was for this workspace; otherwise a fresh one.
          ...(workspaceId === access.adeaWorkspaceId && access.membership !== undefined
            ? { membership: access.membership }
            : {}),
        }
      )).allowed
    })
  )
}
/**
 * Publishes a manager device's newest signed sender keyring to the workspace's machines. Only a
 * member who may run work in the workspace can publish, and only a keyring that verifies against
 * the workspace's anchor and extends the stored one is kept: each machine checks the same again,
 * so this route cannot add a sender. Two managers that publish at once are told apart by the
 * stored revision they built on; the later one gets 409 `RELAY_KEYRING_CONFLICT`, reads the
 * newest keyring and signs its change again on top of it.
 */
export const handlePiDeviceRelayKeyringProgram = (
  request: Request,
  params: Readonly<{
    workspaceId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const access = yield* relayAccessRoute(request, params.workspaceId, dependencies)
      const keyring = yield* readBodyEffect(request)
      const fields = keyring === null ? null : routingFields(keyring)
      if (keyring === null || !fields || fields.workspaceId !== access.workspaceId)
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const storedResponse = yield* relayObjectResponseEffect(
        access.namespace,
        access.workspaceId,
        '/keyring'
      )
      const stored =
        storedResponse.status === 200
          ? keyringFields(yield* settledStep(() => storedResponse.text()))
          : null
      const database = yield* (yield* RequestDatabase).client
      const nodes = yield* Effect.promise(() =>
        listRuntimeNodesForUser(database, params.workspaceId)
      )
      const anchor = relayKeyringAnchor(nodes, stored)
      const trusted = stored
        ? yield* Effect.promise(() =>
            verifiedStoredRelayKeyring(stored, anchor, access.workspaceId)
          )
        : null
      // A stored keyring that no longer verifies is never replaced unchecked: anything could follow
      // it, a lower revision included. The candidate must extend the stored one (revision, digest
      // link, revocations, manager chain), so this route never stores a rollback or a branch.
      const candidate =
        stored !== null && !trusted
          ? null
          : yield* Effect.promise(() =>
              verifiedRelayKeyring(fields, anchor, access.workspaceId, trusted ?? undefined)
            )
      if (!candidate)
        return workspaceJsonResponse(
          { code: 'RELAY_KEYRING_REFUSED' },
          access.resolution,
          request,
          {
            status: 409,
          }
        )
      const answer = yield* publishRelayKeyringEffect(
        access.namespace,
        access.workspaceId,
        keyring,
        keyringRevisionOf(stored)
      )
      if (answer === 'conflict')
        return workspaceJsonResponse(
          { code: 'RELAY_KEYRING_CONFLICT' },
          access.resolution,
          request,
          {
            status: 409,
          }
        )
      // No machine is connected: the keyring is kept and handed to the machine when it connects.
      if (!answer)
        return workspaceJsonResponse({ delivered: false }, access.resolution, request, {
          status: 202,
        })
      return relayAnswer(answer, access.resolution, request)
    })
  )
export function handlePiDeviceRelayKeyring(
  request: Request,
  params: Readonly<{
    workspaceId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  return runWriteRequest(
    provideRequestDatabase(handlePiDeviceRelayKeyringProgram(request, params, dependencies)),
    { request, mapping: (error) => relayFailureResponse(error, request) }
  )
}
/**
 * Returns the newest signed sender keyring, so a session can see when a manager device approved
 * its key. The keyring holds public keys only; a session trusts it only after verifying it.
 */
export const handlePiDeviceRelayKeyringReadProgram = (
  request: Request,
  params: Readonly<{
    workspaceId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const url = new URL(request.url)
      const recipient = url.searchParams.get('recipient')
      const wantsApprovers = url.searchParams.get('approvers') === '1'
      if (wantsApprovers && !(dependencies.namespace ?? workerBindings()?.PI_DEVICE_RELAY))
        return yield* Effect.fail(new RelayNotConfigured())
      const access = yield* relayAccessRoute(
        request,
        params.workspaceId,
        dependencies,
        'workspace.read',
        undefined,
        // Content key wraps are never answered from a kept access; see `relay-access-cache.ts`.
        { cacheable: recipient === null }
      )
      // One read of the stored keyring serves the answer and, with `?approvers=1`, the devices that
      // can approve a request now, by name (adea#324: it used to be read twice).
      const stored = yield* relayObjectResponseEffect(
        access.namespace,
        access.workspaceId,
        '/keyring'
      )
      if (stored.status !== 200 && stored.status !== 404)
        return yield* Effect.fail(new RelayServiceUnavailable())
      const keyring =
        stored.status === 404 ? null : keyringFields(yield* settledStep(() => stored.text()))
      if (stored.status === 200 && !keyring)
        return yield* Effect.fail(new RelayServiceUnavailable())
      const approvers = wantsApprovers
        ? yield* workspaceApproversEffect(access, params.workspaceId, keyring).pipe(
            Effect.catchDefect(() => Effect.succeed({ approvers: [], sealedNames: null }))
          )
        : {}
      if (!keyring)
        return workspaceJsonResponse({ keyring: null, ...approvers }, access.resolution, request)
      // `?after=<revision>`: the kept revisions between that one and the newest, oldest first, so a
      // device that skipped revisions checks every step's digest link (CP190-F46). Each is public
      // and verified by the device; a relay that leaves one out only stops the device taking it.
      const after = url.searchParams.get('after')
      let revisions: unknown[] | undefined
      if (after !== null && /^\d{1,12}$/.test(after)) {
        const kept = yield* Effect.gen(function* () {
          const response = yield* relayObjectResponseEffect(
            access.namespace,
            access.workspaceId,
            `/keyring/revisions?after=${after}`
          )
          return response.ok ? yield* settledStep(() => response.json()) : null
        }).pipe(Effect.catchDefect(() => Effect.succeed(null)))
        const keyrings = (
          kept as {
            keyrings?: unknown
          } | null
        )?.keyrings
        if (Array.isArray(keyrings)) {
          revisions = []
          for (const text of keyrings) {
            if (typeof text !== 'string') continue
            const fields = keyringFields(text)
            if (fields) revisions.push(fields)
          }
        } else {
          revisions = []
        }
      }
      // `?recipient=<key id>`: that key's content key wraps, as `relay/content-keys/:id` serves them,
      // so a machine's minute round is one request. Left out when they cannot be read: the machine
      // then asks that route.
      let wraps: unknown
      if (isPiRelaySenderKeyId(recipient)) {
        const listed = yield* relayObjectResponseEffect(
          access.namespace,
          access.workspaceId,
          `/content-keys?recipient=${recipient}`
        ).pipe(Effect.catchDefect(() => Effect.succeed(null)))
        const answer = listed?.ok
          ? yield* Effect.promise(() => listed.json().catch(() => null))
          : null
        wraps = (answer as { wraps?: unknown } | null)?.wraps
      }
      const requestId = url.searchParams.get('approvalRequest')
      let denial
      if (requestId && REQUEST_ID.test(requestId)) {
        const result = yield* relayObjectResponseEffect(
          access.namespace,
          access.workspaceId,
          `/session-approvals?principal=${encodeURIComponent(access.principalId)}&request=${requestId}`
        ).pipe(Effect.catchDefect(() => Effect.succeed(null)))
        const approval = result?.ok
          ? parsePiRelaySessionApproval(
              yield* Effect.promise(() => result.json().catch(() => null))
            )
          : null
        if (
          approval?.denialSignature &&
          approval.principalId === access.principalId &&
          approval.requestId === requestId
        )
          denial = approval
      }
      return workspaceJsonResponse(
        {
          keyring,
          // The relay object says it checks `?keyring=<revision>` on a sealed command, so a session
          // may reuse this keyring for its next calls instead of reading it before each one.
          ...(stored.headers.get(RELAY_KEYRING_GUARD_HEADER) === '1' ? { guarded: true } : {}),
          ...(revisions ? { revisions } : {}),
          ...(Array.isArray(wraps) ? { wraps } : {}),
          ...(denial ? { denial } : {}),
          ...approvers,
        },
        access.resolution,
        request
      )
    })
  )
export function handlePiDeviceRelayKeyringRead(
  request: Request,
  params: Readonly<{
    workspaceId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  return runRequest(
    provideRequestDatabase(handlePiDeviceRelayKeyringReadProgram(request, params, dependencies)),
    { request, mapping: (error) => relayFailureResponse(error, request) }
  )
}
/** The most a content-key publication may carry: 256 wraps of about 700 bytes each. */
const MAX_CONTENT_KEY_WRAPS_BYTES = 256 * 1024
/**
 * Keeps the wraps of the workspace content key that a manager device published (PUT), and hands
 * one recipient its own wraps (GET). Each wrap is sealed to its recipient and signed by a manager
 * device, which the relay object and the recipient both check, so this route can neither read a
 * key nor hand out its own.
 */
export const handlePiDeviceRelayContentKeysProgram = (
  request: Request,
  params: Readonly<{
    workspaceId: string
    recipientKeyId?: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const access = yield* relayAccessRoute(
        request,
        params.workspaceId,
        dependencies,
        request.method === 'GET' ? 'workspace.read' : 'runtime.invoke'
      )
      if (request.method === 'GET') {
        if (!isPiRelaySenderKeyId(params.recipientKeyId))
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const listed = yield* relayObjectResponseEffect(
          access.namespace,
          access.workspaceId,
          `/content-keys?recipient=${params.recipientKeyId}`
        )
        if (listed.status !== 200) return yield* Effect.fail(new RelayServiceUnavailable())
        return workspaceJsonResponse(
          yield* settledStep(() => listed.json()),
          access.resolution,
          request,
          { headers: { 'cache-control': 'private, no-store' } }
        )
      }
      const wraps = yield* readBoundedTextEffect(request, MAX_CONTENT_KEY_WRAPS_BYTES).pipe(
        Effect.mapError(() => new WorkspaceRouteInvalidRequest())
      )
      if (!wraps) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      // A manager starting a new content key version names it (`?creates=`); the relay keeps the
      // first manager's and refuses the next with 409, which re-reads and wraps that one instead.
      const creates = new URL(request.url).searchParams.get('creates')
      if (creates !== null && !/^[1-9][0-9]{0,8}$/.test(creates))
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const kept = yield* relayObjectResponseEffect(
        access.namespace,
        access.workspaceId,
        `/content-keys?workspace=${encodeURIComponent(access.workspaceId)}${creates === null ? '' : `&creates=${creates}`}`,
        { method: 'POST', headers: { 'content-type': 'application/json' }, body: wraps }
      )
      if (kept.status === 412)
        return workspaceJsonResponse(
          { code: 'RELAY_CONTENT_KEY_VERSION_TAKEN' },
          access.resolution,
          request,
          { status: 409 }
        )
      // Not signed by a manager of the stored keyring for a key it lists. A manager whose keyring
      // moved on meanwhile reads the newest one and publishes again on its next round.
      if (kept.status === 403)
        return workspaceJsonResponse(
          { code: 'RELAY_CONTENT_KEY_WRAPS_REFUSED' },
          access.resolution,
          request,
          { status: 403 }
        )
      if (kept.status === 400) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      if (kept.status !== 204) return yield* Effect.fail(new RelayServiceUnavailable())
      return new Response(null, { status: 204 })
    })
  )
export function handlePiDeviceRelayContentKeys(
  request: Request,
  params: Readonly<{
    workspaceId: string
    recipientKeyId?: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const program = provideRequestDatabase(
    handlePiDeviceRelayContentKeysProgram(request, params, dependencies)
  )
  const mapping = (error: RelayFailure) => relayFailureResponse(error, request)
  return request.method === 'GET'
    ? runRequest(program, { request, mapping })
    : runWriteRequest(program, { request, mapping })
}
/**
 * A session asks the workspace's manager devices to approve its relay signing key (POST), and
 * lists what its member asked (GET). Adea names the principal from the sign-in, so a member asks
 * only for their own keys. Every manager device of a member who manages the workspace lists every
 * member's requests with `?members=all`, so the request shows on all of them; the first to answer
 * wins. Nothing here approves: a manager signs a key into the keyring only after its person
 * compares the key's fingerprint on both screens.
 */
export const handlePiDeviceRelaySessionApprovalsProgram = (
  request: Request,
  params: Readonly<{
    workspaceId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const access = yield* relayAccessRoute(
        request,
        params.workspaceId,
        dependencies,
        'workspace.read'
      )
      const path = `/session-approvals?principal=${encodeURIComponent(access.principalId)}`
      if (request.method === 'GET') {
        const all = new URL(request.url).searchParams.get('members') === 'all'
        if (all && !(yield* managesWorkspaceEffect(access, params.workspaceId)))
          return yield* Effect.fail(new WorkspaceRouteUnavailable())
        const listed = yield* relayObjectResponseEffect(
          access.namespace,
          access.workspaceId,
          all ? '/session-approvals?all=1' : path
        )
        if (listed.status !== 200) return yield* Effect.fail(new RelayServiceUnavailable())
        return workspaceJsonResponse(
          yield* settledStep(() => listed.json()),
          access.resolution,
          request
        )
      }
      const retry = new URL(request.url).searchParams.get('retry')
      if (retry !== null && !REQUEST_ID.test(retry))
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const asked = yield* readBoundedTextEffect(request, 1024).pipe(
        Effect.mapError(() => new WorkspaceRouteInvalidRequest())
      )
      // A machine asks only as itself: the reference it names must be one of the workspace's paired
      // machines, and the key it asks for that machine's own signing key, so an approved entry
      // never carries one machine's reference with another key.
      const machine = parsePiRelaySessionApprovalRequest(asked)
      if (machine?.deviceId !== undefined) {
        const nodes = yield* settledStep(async () =>
          listRuntimeNodesForUser(access.database, params.workspaceId)
        )
        const named = nodes.some(
          (node) =>
            node.pairingState === 'paired' &&
            node.controlPlaneRuntimeNodeRefId === machine.deviceId &&
            node.keys.some(
              (key) =>
                key.role === 'signing' &&
                key.retiredAt === null &&
                key.publicKey === machine.signingPublicKey
            )
        )
        if (!named) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      }
      const created = yield* relayObjectResponseEffect(
        access.namespace,
        access.workspaceId,
        retry === null ? path : `${path}&retry=${retry}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: asked,
        }
      )
      if (created.status === 400) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      if (created.status === 429) {
        // The person's own waiting requests, or the whole workspace's, fill the queue.
        const own = (yield* settledStep(() => created.text())).includes(
          RELAY_APPROVALS_PERSON_LIMIT_CODE
        )
        return workspaceJsonResponse(
          {
            code: own ? RELAY_APPROVALS_PERSON_LIMIT_CODE : 'RELAY_APPROVALS_FULL',
            message: own
              ? 'You already have several requests waiting. Answer one, or wait 10 minutes.'
              : 'This workspace has too many requests waiting. Try again in a few minutes.',
          },
          access.resolution,
          request,
          { status: 429 }
        )
      }
      if (created.status !== 201) return yield* Effect.fail(new RelayServiceUnavailable())
      const createdBody = yield* settledStep(() => created.json())
      const approval = parsePiRelaySessionApproval(createdBody)
      if (approval)
        notifyAfterResponse([
          {
            userId: access.resolution.principal.userId,
            kind: 'device_request',
            eventKey: `device:${approval.requestId}`,
            link: { workspaceId: params.workspaceId },
          },
        ])
      return workspaceJsonResponse(createdBody, access.resolution, request, { status: 201 })
    })
  )
export function handlePiDeviceRelaySessionApprovals(
  request: Request,
  params: Readonly<{
    workspaceId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const program = provideRequestDatabase(
    handlePiDeviceRelaySessionApprovalsProgram(request, params, dependencies)
  )
  const mapping = (error: RelayFailure) => relayFailureResponse(error, request)
  return request.method === 'GET'
    ? runRequest(program, { request, mapping })
    : runWriteRequest(program, { request, mapping })
}
/**
 * Removes an approval request once a manager device answered it: the member's own, or, for a
 * workspace manager, any member's named with `?principal=`. The other managers then no longer see it.
 */
export const handlePiDeviceRelaySessionApprovalProgram = (
  request: Request,
  params: Readonly<{
    workspaceId: string
    requestId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const access = yield* relayAccessRoute(
        request,
        params.workspaceId,
        dependencies,
        'workspace.read'
      )
      if (!REQUEST_ID.test(params.requestId))
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const named = new URL(request.url).searchParams.get('principal')
      if (named !== null && !USER_PRINCIPAL.test(named))
        return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const principalId = named ?? access.principalId
      if (
        principalId !== access.principalId &&
        !(yield* managesWorkspaceEffect(access, params.workspaceId))
      )
        return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const path = `/session-approvals?principal=${encodeURIComponent(principalId)}&request=${params.requestId}`
      if (request.method === 'PUT') {
        const body = yield* readBoundedRequestBytesEffect(request, 86)
        const signature = body ? UTF8_DECODER.decode(body) : null
        if (!isPiRelayDeviceDenialSignature(signature))
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const listed = yield* relayObjectResponseEffect(access.namespace, access.workspaceId, path)
        if (listed.status === 404) return yield* Effect.fail(new WorkspaceRouteUnavailable())
        if (listed.status !== 200) return yield* Effect.fail(new RelayServiceUnavailable())
        const approval = parsePiRelaySessionApproval(yield* settledStep(() => listed.json()))
        if (
          !approval ||
          approval.principalId !== principalId ||
          approval.requestId !== params.requestId
        )
          return yield* Effect.fail(new WorkspaceRouteUnavailable())
        const database = yield* (yield* RequestDatabase).client
        const nodes = yield* Effect.promise(() =>
          listRuntimeNodesForUser(database, params.workspaceId)
        )
        // Any manager of the verified keyring may deny; before a keyring, the anchor machine.
        const { keyring, anchor } = yield* storedRelayKeyringEffect(access, nodes)
        const managerKeys = keyring
          ? keyringManagers(keyring).map((manager) => manager.signingPublicKey)
          : anchor
            ? [anchor.primarySigningPublicKey]
            : []
        if (
          managerKeys.length === 0 ||
          !(yield* Effect.promise(() =>
            verifyPiRelayDeviceDenial(
              access.workspaceId,
              { ...approval, denialSignature: signature },
              managerKeys
            )
          ))
        )
          return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
        const result = yield* relayObjectResponseEffect(
          access.namespace,
          access.workspaceId,
          path,
          {
            method: 'PUT',
            body: signature,
          }
        )
        if (result.status === 404) return yield* Effect.fail(new WorkspaceRouteUnavailable())
        if (result.status !== 204) return yield* Effect.fail(new RelayServiceUnavailable())
        return workspaceJsonResponse({ denied: true }, access.resolution, request)
      }
      const closed = yield* relayObjectResponseEffect(access.namespace, access.workspaceId, path, {
        method: 'DELETE',
      })
      if (closed.status === 404) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      if (closed.status !== 204) return yield* Effect.fail(new RelayServiceUnavailable())
      return workspaceJsonResponse({ closed: true }, access.resolution, request)
    })
  )
export function handlePiDeviceRelaySessionApproval(
  request: Request,
  params: Readonly<{
    workspaceId: string
    requestId: string
  }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  return runWriteRequest(
    provideRequestDatabase(
      handlePiDeviceRelaySessionApprovalProgram(request, params, dependencies)
    ),
    { request, mapping: (error) => relayFailureResponse(error, request) }
  )
}
/**
 * The reference of a conversation's durable session on a machine (`conv_` and 64 hex characters):
 * the same for every turn of the conversation, and opaque, so the machine learns no Adea id.
 * In a group each person who asks has a session of their own: a session remembers what it was told,
 * and a member may read less of the group than another. A direct chat that became a group therefore
 * never carries its session, with the messages from before the others joined, into the group.
 * A group's other Agent (`askedAgentId`) keeps sessions of its own, apart from the lead's.
 */
const CONVERSATION_REF_CACHE_LIMIT = 256
const conversationRefs = new Map<string, string>()
/**
 * The reference is a pure function of these four strings, so the isolate keeps a bounded number
 * of recent results: a repeated handover for the same conversation does not hash again. Length
 * prefixes keep the key collision-free for any string values.
 */
export async function conversationSessionRef(
  workspaceId: string,
  channelId: string,
  groupAddresserUserId?: string,
  askedAgentId?: string
) {
  const addresser = groupAddresserUserId ? `:group:${groupAddresserUserId}` : ''
  const asked = askedAgentId ? `:agent:${askedAgentId}` : ''
  const key = `${workspaceId.length}:${workspaceId}${channelId.length}:${channelId}${addresser.length}:${addresser}${asked.length}:${asked}`
  const known = conversationRefs.get(key)
  if (known !== undefined) return known
  const digest = await crypto.subtle.digest(
    'SHA-256',
    UTF8_ENCODER.encode(`adea-conversation:${workspaceId}:${channelId}${addresser}${asked}`)
  )
  const ref = `conv_${Buffer.from(digest).toString('hex')}`
  while (conversationRefs.size >= CONVERSATION_REF_CACHE_LIMIT) {
    const oldest = conversationRefs.keys().next().value
    if (oldest === undefined) break
    conversationRefs.delete(oldest)
  }
  conversationRefs.set(key, ref)
  return ref
}

/**
 * The intent of a turn the signed-in member admitted, for that member's session to hand to the
 * machine inside a sealed command. Only the turn's own author reads it, and only while the turn is
 * unfenced and its intent lifetime lasts. The machine sets the audience itself.
 */
export const handlePiDeviceRelayLeadIntentProgram = (
  request: Request,
  params: Readonly<{
    workspaceId: string
    intentId: string
  }>,
  dependencies: RelayRouteDependencies &
    Readonly<{
      now?: () => number
    }> = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const intentIdValid = UUID.test(params.intentId)
      const access = yield* relayAccessRoute(
        request,
        params.workspaceId,
        dependencies,
        'runtime.invoke',
        groupMemberTurn(params, intentIdValid)
      )
      if (!intentIdValid) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const database = yield* (yield* RequestDatabase).client
      const handover = yield* Effect.promise(() =>
        withCurrentLeadTurnProduct(
          database,
          access.workspaceId,
          params.intentId,
          async (product) => {
            const now = dependencies.now?.() ?? Date.now()
            if (
              product.workspaceId !== params.workspaceId ||
              product.agentWorkspaceId !== product.workspaceId ||
              product.actorUserId !== access.resolution.principal.userId ||
              readFenceEnvelope(product, now) !== null
            )
              return undefined
            const intent = leadIntentEvidence(product, PI_DEVICE_RELAY_INTENT_LIFETIME_MS, now)
            // The machine takes only a sealed prompt, so a prompt Adea could read never reaches it.
            if (!intent) return undefined
            // Prepare and dispatch repeat the admission instant, so a retried command is the same one.
            // The conversation's project rides beside the intent: the session adds it as the intent's
            // `conversationProjectId` only for a machine that advertises it, and never as `projectId`,
            // a Control Plane scope (see `leadIntentEvidence`).
            return {
              intent,
              admittedAt: product.intentCreatedAt,
              conversationRef: await conversationSessionRef(
                product.workspaceId,
                product.channelId,
                product.inGroup ? product.actorUserId : undefined,
                product.ownPrompt ? product.agentId : undefined
              ),
              // The intent names the id the turn runs under; the session reads the message itself.
              ...(product.ownPrompt ? { triggerMessageId: product.triggerMessageId } : {}),
              ...(product.conversationProjectId
                ? { conversationProjectId: product.conversationProjectId }
                : {}),
            }
          }
        ).catch((error: unknown) => {
          // An intent that is no longer current evidence (its lead was re-pinned, its audience or
          // topic changed) is not handed out: the same refusal as one that does not exist, never a
          // 500.
          if (error instanceof Error && LEAD_TURN_REFUSALS.has(error.message)) return undefined
          throw error
        })
      )
      if (!handover) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      return workspaceJsonResponse(handover, access.resolution, request, {
        headers: { 'cache-control': 'private, no-store' },
      })
    })
  )
export function handlePiDeviceRelayLeadIntent(
  request: Request,
  params: Readonly<{
    workspaceId: string
    intentId: string
  }>,
  dependencies: RelayRouteDependencies &
    Readonly<{
      now?: () => number
    }> = {}
): Promise<Response> {
  return runRequest(
    provideRequestDatabase(handlePiDeviceRelayLeadIntentProgram(request, params, dependencies)),
    { request, mapping: (error) => relayFailureResponse(error, request) }
  )
}

/**
 * The group-scoped check of the lead-turn relay routes: the intent is the member's own, in a
 * group they are admitted to now (#388).
 */
const groupMemberTurn =
  (
    params: Readonly<{ workspaceId: string; intentId: string }>,
    intentIdValid?: boolean
  ): RelayGroupMemberCheck =>
  (database, userId) =>
    (intentIdValid ?? UUID.test(params.intentId))
      ? groupMemberLeadTurn(database, params.workspaceId, params.intentId, userId)
      : Promise.resolve(false)

/**
 * Whether this access may reach the machine: a member let in by the group-scoped check reaches
 * only a paired machine they own, and a machine whose owner lacks `runtime.invoke` serves only
 * that owner. Any other member reaches any paired machine of the workspace, as before.
 */
async function relayMachineAllowed(
  database: AgentHqDatabase,
  access: Pick<RelayAccess, 'groupScoped' | 'resolution'>,
  workspaceId: string,
  /** The paired machine's owner, as `runtimeNodeOwner` or `relayMachineOf` reads it. */
  owner: string | undefined
): Promise<boolean> {
  const userId = access.resolution.principal.userId
  if (access.groupScoped) return owner === userId
  return owner === undefined || owner === userId || holdsRuntimeInvoke(database, workspaceId, owner)
}

/** The repository's refusals of an intent that is not current evidence. */
const LEAD_TURN_REFUSALS = new Set(['Lead turn version conflict', 'Lead turn unavailable'])
/** The lead-turn steps a session drives over the relay and then records here. */
const RELAY_LEAD_TURN_STEPS = [
  'prepare',
  'dispatch',
  'status',
  'cancel',
  'progress',
  'children',
  'child-target',
  'child-cancel',
  'child-publication',
] as const
const RELAY_LEAD_TURN_STEP_SET: ReadonlySet<string> = new Set(RELAY_LEAD_TURN_STEPS)
/** The steps an open window repeats every few seconds while a turn runs. They start nothing. */
const RELAY_LEAD_TURN_POLLS: ReadonlySet<string> = new Set(['status', 'children', 'progress'])
const DELEGATION_ID = /^dlg_[0-9A-HJKMNP-TV-Z]{26}$/
function childrenPage(value: unknown) {
  try {
    return leadTurnChildrenQuery(value ?? {})
  } catch {
    return null
  }
}
/**
 * Records one lead-turn step the member's session drove on its machine. The session relays the
 * machine's signed answers; Adea attests each against the keyring its manager devices signed,
 * then runs the same lead runtime it always has with those answers as the Control Plane's. It
 * never opens a sealed payload, and a session cannot record a state its machine did not sign.
 */
export const handleLeadTurnRelayProgram = (
  request: Request,
  params: Readonly<{
    workspaceId: string
    intentId: string
    step: string
  }>,
  dependencies: RelayRouteDependencies &
    Readonly<{
      now?: () => number
    }> = {}
): Effect.Effect<Response, RelayFailure, RequestDatabase | RuntimeConfig> =>
  Effect.scoped(
    Effect.gen(function* () {
      const intentIdValid = UUID.test(params.intentId)
      const access = yield* relayAccessRoute(
        request,
        params.workspaceId,
        dependencies,
        'runtime.invoke',
        groupMemberTurn(params, intentIdValid)
      )
      const operation = RELAY_LEAD_TURN_STEP_SET.has(params.step)
        ? (params.step as (typeof RELAY_LEAD_TURN_STEPS)[number])
        : undefined
      if (!operation || !intentIdValid) return yield* Effect.fail(new WorkspaceRouteUnavailable())
      const text = yield* readBoundedTextEffect(request, PI_DEVICE_RELAY_MAX_ENVELOPE * 2).pipe(
        Effect.mapError(() => new WorkspaceRouteInvalidRequest())
      )
      const body = routingFields(text)
      if (!body) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const stored = yield* relayObjectResponseEffect(
        access.namespace,
        access.workspaceId,
        '/keyring'
      )
      const keyring =
        stored.status === 200 ? keyringFields(yield* settledStep(() => stored.text())) : null
      const database = yield* (yield* RequestDatabase).client
      const nodes = yield* Effect.promise(() =>
        listRuntimeNodesForUser(database, params.workspaceId)
      )
      const now = yield* Effect.sync(() => dependencies.now?.() ?? Date.now())
      const deviceIds = new Set<string>()
      for (const node of nodes) {
        if (node.pairingState === 'paired' && node.controlPlaneRuntimeNodeRefId)
          deviceIds.add(node.controlPlaneRuntimeNodeRefId)
      }
      const attested = yield* attestedLeadAnswersEffect({
        answers: body.answers,
        keyring,
        primary: relayKeyringAnchor(nodes, keyring),
        deviceIds,
        workspaceId: access.workspaceId,
        now: new Date(now),
      })
      if (!attested) return yield* Effect.fail(new WorkspaceRouteInvalidRequest())
      const scope = {
        workspaceId: params.workspaceId,
        intentId: params.intentId,
        userId: access.resolution.principal.userId,
      }
      // A turn runs on the machine that prepared it for its whole life. An answer from any other
      // machine is refused, never recorded as this turn's: retrying elsewhere is a new turn.
      //
      // A poll (status, children, progress) reads the whole turn here, once: the machine's answers
      // are already in this request, so nothing is awaited between this read and what it answers,
      // and the runtime starts from it instead of proving the same turn again for each part.
      const reader = { kind: 'user' as const, userId: scope.userId }
      const polled = RELAY_LEAD_TURN_POLLS.has(operation)
      const record = polled
        ? yield* Effect.promise(() =>
            readLeadTurnStatusRecord(database, params.workspaceId, params.intentId, reader).catch(
              absentUnlessTemporary
            )
          )
        : undefined
      const bound = polled
        ? record?.runtime
        : yield* Effect.promise(() =>
            readLeadTurnRuntime(database, params.workspaceId, params.intentId, reader).catch(
              absentUnlessTemporary
            )
          )
      if (bound?.runtimeNodeRefId && bound.runtimeNodeRefId !== attested.deviceId)
        return workspaceJsonResponse(
          { code: 'LEAD_TURN_MACHINE_MISMATCH' },
          access.resolution,
          request,
          { status: 409 }
        )
      // A member's group turn runs only on a machine they own, and a machine a member paired serves
      // only that member's own turns (#388).
      const machineAllowed = yield* Effect.promise(() =>
        runtimeNodeOwner(database, params.workspaceId, { deviceId: attested.deviceId }).then(
          (owner) => relayMachineAllowed(database, access, params.workspaceId, owner)
        )
      )
      if (!machineAllowed)
        return workspaceJsonResponse(
          { code: 'LEAD_TURN_MACHINE_NOT_PERMITTED' },
          access.resolution,
          request,
          { status: 409 }
        )
      const consumedRefusals = new Set<string>()
      const service = yield* Effect.sync(() =>
        createLeadTurnProductEffect(database, {
          ...leadTurnDependencies(
            access.workspaceId,
            relayedLeadCall(attested.answers, (key) => consumedRefusals.add(key)),
            undefined,
            () => now
          ),
          runtimeNodeRefId: attested.deviceId,
          notify: notifyLeadTurn,
        })
      )
      const page = operation === 'children' ? childrenPage(body.page) : null
      // Persist only attested final refusals, after publication work has committed or rolled back.
      const retainRefusals = () =>
        Effect.gen(function* () {
          let retained = 0
          for (const [key, answer] of attested.answers) {
            if (!consumedRefusals.has(key)) continue
            const [name, delegationId] = key.split('#')
            const refusal = publicationRefusalFromAnswer(name!, answer)
            const evidence = attested.evidence.get(key)
            if (!refusal || !evidence) continue
            if (
              refusal.code === 'PI_LEAD_PUBLICATION_REFUSED'
                ? operation !== 'status' || delegationId !== undefined
                : operation !== 'child-publication' || delegationId === undefined
            )
              continue
            yield* settledStep(() =>
              retainLeadPublicationRefusal(
                database,
                scope.workspaceId,
                scope.intentId,
                { kind: 'user', userId: scope.userId },
                {
                  deviceId: attested.deviceId,
                  ...(delegationId ? { delegationId } : {}),
                  refusal,
                  evidence,
                }
              )
            )
            retained++
          }
          return retained
        })
      // The publication: any throw in it, synchronous or not, is the publication's failure, which
      // the retention below answers. It is not a defect of the request.
      const publication = Effect.gen(function* () {
        // The page and child are the ones the session asked its machine about; the runtime checks
        // the signed answer against them.
        const delegationId =
          typeof body.delegationId === 'string' && DELEGATION_ID.test(body.delegationId)
            ? body.delegationId
            : null
        const afterSequence =
          Number.isSafeInteger(body.afterSequence) && (body.afterSequence as number) >= 0
            ? (body.afterSequence as number)
            : null
        const payload =
          operation === 'progress'
            ? afterSequence !== null && (yield* service.progress(scope, afterSequence, record))
            : operation === 'children'
              ? page && (yield* service.children(scope, page, record, body.titles))
              : operation === 'child-target'
                ? delegationId && (yield* service.childTarget(scope, delegationId))
                : operation === 'child-cancel'
                  ? delegationId && (yield* service.childCancel(scope, delegationId))
                  : operation === 'child-publication'
                    ? yield* service.publishChildren(scope, body.titles)
                    : operation === 'status'
                      ? { leadTurn: yield* service.status(scope, record) }
                      : { leadTurn: yield* service[operation](scope) }
        if (!payload) return workspaceInvalidRequestResponse(request)
        const retained = yield* retainRefusals()
        const projected =
          retained && operation === 'status'
            ? { leadTurn: yield* service.snapshot(scope) }
            : payload
        return workspaceJsonResponse(projected, access.resolution, request, {
          headers: { 'cache-control': 'private, no-store' },
        })
      })
      const answered = yield* Effect.exit(publication)
      if (Exit.isSuccess(answered)) return answered.value
      if (Cause.hasInterrupts(answered.cause)) return yield* Effect.failCause(answered.cause)
      // The publication transaction has unwound. A separate authorized transaction retains
      // final evidence; failure to retain it must never be reported as a durable outcome.
      const retained = yield* Effect.exit(retainRefusals())
      if (Exit.isFailure(retained) && Cause.hasInterrupts(retained.cause))
        return yield* Effect.failCause(retained.cause)
      // Fail closed, including revoked authority or a changed binding.
      if (Exit.isSuccess(retained) && retained.value > 0)
        return yield* Effect.fail(new RelayPublicationWithheld({ resolution: access.resolution }))
      return yield* Effect.fail(new WorkspaceRouteUnavailable())
    })
  )
export function handleLeadTurnRelay(
  request: Request,
  params: Readonly<{
    workspaceId: string
    intentId: string
    step: string
  }>,
  dependencies: RelayRouteDependencies &
    Readonly<{
      now?: () => number
    }> = {}
): Promise<Response> {
  return runWriteRequest(
    provideRequestDatabase(handleLeadTurnRelayProgram(request, params, dependencies)),
    { request, mapping: (error) => relayFailureResponse(error, request) }
  )
}
function relayAnswer(
  answer: {
    status: number
    body: string
  },
  resolution: Parameters<typeof workspaceJsonResponse>[1],
  request: Request
) {
  return workspaceJsonResponse(parsed(answer.body), resolution, request, { status: answer.status })
}

/** Compatibility port for native consumers. */
export function relayAccess(...args: Parameters<typeof relayAccessEffect>) {
  return runEffectPromise(relayAccessEffect(...args))
}
