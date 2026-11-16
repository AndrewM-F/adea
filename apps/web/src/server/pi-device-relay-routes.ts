import 'server-only'

import {
  controlPlaneScopeIds,
  retainLeadPublicationRefusal,
  listRuntimeNodesForUser,
  readLeadTurnRuntime,
  readRuntimeNode,
  RuntimeNodeError,
  withCurrentLeadTurnProduct,
} from '@adea-ai/db'
import {
  isPiRelaySenderKeyId,
  PI_DEVICE_RELAY_MAX_ENVELOPE,
  PI_DEVICE_RELAY_INTENT_LIFETIME_MS,
  type PiDeviceRelayQueuedResult,
} from '@adea-ai/types/pi-device-relay'

import { applicationDatabase } from './database'
import { guardDesktopWorkspaceRequest } from './desktop-workspace'
import { leadIntentEvidence, readFenceEnvelope } from './lead-product-reader'
import { leadTurnDependencies } from './lead-turn-composition'
import { createLeadTurnProduct } from './lead-turn-product'
import { leadTurnChildrenQuery } from './lead-turn-children'
import {
  attestedLeadAnswers,
  relayedLeadCall,
  publicationRefusalFromAnswer,
} from './lead-turn-relay'
import { relayPrimaryDevice } from './pi-device-relay-primary'
import {
  publishRelayKeyring,
  relayEnvelope,
  relayObject,
  type RelayNamespace,
} from './pi-device-relay'
import { workerBindings } from './worker-bindings'
import { authorizeWorkspace } from './workspace-authorization'
import { resolveWorkspacePrincipal } from './workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from './workspace-response'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu
const REQUEST_ID = /^[0-9a-f]{32}$/
const USER_PRINCIPAL = /^user:[A-Za-z0-9_-]{1,128}$/

export type RelayRouteDependencies = Readonly<{ namespace?: RelayNamespace | undefined }>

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

async function readBody(request: Request): Promise<string | null> {
  const text = await request.text()
  return text.length > 0 && text.length <= PI_DEVICE_RELAY_MAX_ENVELOPE ? text : null
}

/**
 * Carries one sealed command from a signed-in session to one of the workspace's machines and
 * returns that machine's answer unchanged: a sealed result only the sender can open, or the Pi
 * host's rejection code. The worker checks that the session may run work in the workspace and
 * that the envelope names this workspace and this machine; it cannot read the command.
 */
export async function handlePiDeviceRelayEnvelope(
  request: Request,
  params: Readonly<{ workspaceId: string; runtimeNodeId: string }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  if (!UUID.test(params.workspaceId) || !UUID.test(params.runtimeNodeId))
    return workspaceUnavailableResponse(request)
  const resolution = await resolveWorkspacePrincipal(request)
  if (!resolution) return workspaceUnavailableResponse(request, 401)
  if (
    !(await authorizeWorkspace(resolution.principal, 'runtime.invoke', params.workspaceId)).allowed
  )
    return workspaceUnavailableResponse(request)
  const namespace = dependencies.namespace ?? workerBindings()?.PI_DEVICE_RELAY
  if (!namespace) return workspaceUnavailableResponse(request, 503)
  const envelope = await readBody(request)
  const fields = envelope === null ? null : routingFields(envelope)
  if (envelope === null || !fields) return workspaceInvalidRequestResponse(request)
  const database = applicationDatabase()
  const scope = await controlPlaneScopeIds(database, { workspaceId: params.workspaceId })
  let node
  try {
    node = await readRuntimeNode(database, params.workspaceId, params.runtimeNodeId)
  } catch (error) {
    if (error instanceof RuntimeNodeError) return workspaceUnavailableResponse(request)
    throw error
  }
  const targetDeviceId = node.controlPlaneRuntimeNodeRefId
  if (
    !scope ||
    !targetDeviceId ||
    node.pairingState !== 'paired' ||
    fields.workspaceId !== scope.workspaceId ||
    fields.targetDeviceId !== targetDeviceId
  )
    return workspaceInvalidRequestResponse(request)
  // The session chooses whether a command waits for an offline machine; nothing is ever moved.
  const queue = new URL(request.url).searchParams.get('queue') === '1'
  let outcome
  try {
    outcome = await relayEnvelope(namespace, scope.workspaceId, {
      targetDeviceId,
      principalId: `user:${resolution.principal.userId}`,
      envelope,
      queue,
    })
  } catch (error) {
    if (!(error instanceof Error) || error.message !== 'PI_DEVICE_RELAY_UNAVAILABLE') throw error
    // The machine was sent the envelope but no answer came back (its socket dropped or it timed
    // out), so it may have run the command. The session resends the same envelope, which the
    // machine's replay store answers without running it again.
    return workspaceJsonResponse({ code: 'RELAY_UNAVAILABLE' }, resolution, request, {
      status: 502,
    })
  }
  if (outcome.kind === 'answered') return relayAnswer(outcome, resolution, request)
  if (outcome.kind === 'queued')
    return workspaceJsonResponse(
      { code: 'RELAY_DEVICE_OFFLINE', queued: true, expiresAt: outcome.expiresAt },
      resolution,
      request,
      { status: 202 }
    )
  return workspaceJsonResponse(
    {
      code: 'RELAY_DEVICE_OFFLINE',
      queued: false,
      ...(outcome.kind === 'not_queued' ? { reason: outcome.code } : {}),
    },
    resolution,
    request,
    { status: 409 }
  )
}

/**
 * Which of the workspace's machines hold their relay socket now, and when each was last seen.
 * Web and mobile show it so a person sees that a machine is offline before choosing it.
 */
export async function handlePiDeviceRelayPresence(
  request: Request,
  params: Readonly<{ workspaceId: string }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const access = await relayAccess(request, params.workspaceId, dependencies, 'workspace.read')
  if (access instanceof Response) return access
  const listed = await relayObject(access.namespace, access.workspaceId, '/presence')
  if (listed.status !== 200) return workspaceUnavailableResponse(request, 503)
  return workspaceJsonResponse(await listed.json(), access.resolution, request, {
    headers: { 'cache-control': 'private, no-store' },
  })
}

const COMMAND_ID = /^cmd_[A-Za-z0-9_-]{8,64}$/

/**
 * One of the member's queued commands (GET): still waiting for its machine, or that machine's
 * sealed answer, which only the sending session can open. DELETE withdraws a command still
 * waiting, so choosing another machine never leaves it to run later on the first.
 */
export async function handlePiDeviceRelayQueued(
  request: Request,
  params: Readonly<{ workspaceId: string; commandId: string }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const access = await relayAccess(request, params.workspaceId, dependencies)
  if (access instanceof Response) return access
  if (!COMMAND_ID.test(params.commandId)) return workspaceInvalidRequestResponse(request)
  const path = `/queued?principal=${encodeURIComponent(access.principalId)}&command=${params.commandId}`
  if (request.method === 'DELETE') {
    const withdrawn = await relayObject(access.namespace, access.workspaceId, path, {
      method: 'DELETE',
    })
    if (withdrawn.status === 404) return workspaceUnavailableResponse(request, 404)
    if (withdrawn.status !== 204) return workspaceUnavailableResponse(request, 503)
    return workspaceJsonResponse({ withdrawn: true }, access.resolution, request)
  }
  const read = await relayObject(access.namespace, access.workspaceId, path)
  if (read.status === 404) return workspaceUnavailableResponse(request, 404)
  if (read.status !== 200) return workspaceUnavailableResponse(request, 503)
  const queued = (await read.json()) as PiDeviceRelayQueuedResult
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
}

function parsed(body: string): unknown {
  try {
    return body === '' ? null : JSON.parse(body)
  } catch {
    return null
  }
}

export type RelayAccess = Readonly<{
  resolution: NonNullable<Awaited<ReturnType<typeof resolveWorkspacePrincipal>>>
  namespace: RelayNamespace
  /** The Control Plane workspace the relay object serves. */
  workspaceId: string
  /** The signed-in member, as the principal the primary device approves keys for. */
  principalId: string
}>

/**
 * Checks that the signed-in member holds the permission, and finds its relay. Running work needs
 * `runtime.invoke`; reading the keyring, asking for approval and fetching one's own content key
 * wraps need only `workspace.read`, so every member can be approved to read sealed history.
 */
export async function relayAccess(
  request: Request,
  workspaceId: string,
  dependencies: RelayRouteDependencies,
  permission: 'runtime.invoke' | 'workspace.read' = 'runtime.invoke'
): Promise<Response | RelayAccess> {
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  if (!UUID.test(workspaceId)) return workspaceUnavailableResponse(request)
  const resolution = await resolveWorkspacePrincipal(request)
  if (!resolution) return workspaceUnavailableResponse(request, 401)
  if (!(await authorizeWorkspace(resolution.principal, permission, workspaceId)).allowed)
    return workspaceUnavailableResponse(request)
  const namespace = dependencies.namespace ?? workerBindings()?.PI_DEVICE_RELAY
  if (!namespace) return workspaceUnavailableResponse(request, 503)
  const scope = await controlPlaneScopeIds(applicationDatabase(), { workspaceId })
  if (!scope) return workspaceUnavailableResponse(request)
  return {
    resolution,
    namespace,
    workspaceId: scope.workspaceId,
    principalId: `user:${resolution.principal.userId}`,
  }
}

/** Whether the signed-in member manages the workspace, as its primary device's person does. */
async function managesWorkspace(access: RelayAccess, workspaceId: string): Promise<boolean> {
  return (await authorizeWorkspace(access.resolution.principal, 'workspace.update', workspaceId))
    .allowed
}

/**
 * Publishes the primary device's newest signed sender keyring to the workspace's machines. Only a
 * member who may run work in the workspace can publish; each machine accepts it only when it
 * verifies against the primary device key it pinned at pairing, so this route cannot add a sender.
 */
export async function handlePiDeviceRelayKeyring(
  request: Request,
  params: Readonly<{ workspaceId: string }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const access = await relayAccess(request, params.workspaceId, dependencies)
  if (access instanceof Response) return access
  const keyring = await readBody(request)
  const fields = keyring === null ? null : routingFields(keyring)
  if (keyring === null || !fields || fields.workspaceId !== access.workspaceId)
    return workspaceInvalidRequestResponse(request)
  const answer = await publishRelayKeyring(access.namespace, access.workspaceId, keyring)
  // No machine is connected: the keyring is kept and handed to the machine when it connects.
  if (!answer)
    return workspaceJsonResponse({ delivered: false }, access.resolution, request, { status: 202 })
  return relayAnswer(answer, access.resolution, request)
}

/**
 * Returns the newest signed sender keyring, so a session can see when the primary device approved
 * its key. The keyring holds public keys only; a session trusts it only after verifying it.
 */
export async function handlePiDeviceRelayKeyringRead(
  request: Request,
  params: Readonly<{ workspaceId: string }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const access = await relayAccess(request, params.workspaceId, dependencies, 'workspace.read')
  if (access instanceof Response) return access
  const stored = await relayObject(access.namespace, access.workspaceId, '/keyring')
  if (stored.status === 404)
    return workspaceJsonResponse({ keyring: null }, access.resolution, request)
  if (stored.status !== 200) return workspaceUnavailableResponse(request, 503)
  const keyring = routingFields(await stored.text())
  if (!keyring) return workspaceUnavailableResponse(request, 503)
  return workspaceJsonResponse({ keyring }, access.resolution, request)
}

/** The most a content-key publication may carry: 256 wraps of about 700 bytes each. */
const MAX_CONTENT_KEY_WRAPS_BYTES = 256 * 1_024

/**
 * Keeps the wraps of the workspace content key that the primary device published (PUT), and hands
 * one recipient its own wraps (GET). Each wrap is sealed to its recipient and signed by the primary
 * device, which the recipient checks, so this route can neither read a key nor hand out its own.
 */
export async function handlePiDeviceRelayContentKeys(
  request: Request,
  params: Readonly<{ workspaceId: string; recipientKeyId?: string }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const access = await relayAccess(
    request,
    params.workspaceId,
    dependencies,
    request.method === 'GET' ? 'workspace.read' : 'runtime.invoke'
  )
  if (access instanceof Response) return access
  if (request.method === 'GET') {
    if (!isPiRelaySenderKeyId(params.recipientKeyId))
      return workspaceInvalidRequestResponse(request)
    const listed = await relayObject(
      access.namespace,
      access.workspaceId,
      `/content-keys?recipient=${params.recipientKeyId}`
    )
    if (listed.status !== 200) return workspaceUnavailableResponse(request, 503)
    return workspaceJsonResponse(await listed.json(), access.resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  }
  const wraps = await request.text()
  if (wraps.length < 1 || wraps.length > MAX_CONTENT_KEY_WRAPS_BYTES)
    return workspaceInvalidRequestResponse(request)
  const kept = await relayObject(
    access.namespace,
    access.workspaceId,
    `/content-keys?workspace=${encodeURIComponent(access.workspaceId)}`,
    { method: 'POST', headers: { 'content-type': 'application/json' }, body: wraps }
  )
  if (kept.status === 400) return workspaceInvalidRequestResponse(request)
  if (kept.status !== 204) return workspaceUnavailableResponse(request, 503)
  return new Response(null, { status: 204 })
}

/**
 * A session asks the primary device to approve its relay signing key (POST), and lists what its
 * member asked (GET). Adea names the principal from the sign-in, so a member asks only for their
 * own keys. A workspace manager's primary device lists every member's requests with
 * `?members=all`. Nothing here approves: the primary device signs a key into the keyring only
 * after its person compares the key's fingerprint on both screens.
 */
export async function handlePiDeviceRelaySessionApprovals(
  request: Request,
  params: Readonly<{ workspaceId: string }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const access = await relayAccess(request, params.workspaceId, dependencies, 'workspace.read')
  if (access instanceof Response) return access
  const path = `/session-approvals?principal=${encodeURIComponent(access.principalId)}`
  if (request.method === 'GET') {
    const all = new URL(request.url).searchParams.get('members') === 'all'
    if (all && !(await managesWorkspace(access, params.workspaceId)))
      return workspaceUnavailableResponse(request)
    const listed = await relayObject(
      access.namespace,
      access.workspaceId,
      all ? '/session-approvals?all=1' : path
    )
    if (listed.status !== 200) return workspaceUnavailableResponse(request, 503)
    return workspaceJsonResponse(await listed.json(), access.resolution, request)
  }
  const asked = await request.text()
  if (asked.length > 1_024) return workspaceInvalidRequestResponse(request)
  const created = await relayObject(access.namespace, access.workspaceId, path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: asked,
  })
  if (created.status === 400) return workspaceInvalidRequestResponse(request)
  if (created.status === 429)
    return workspaceJsonResponse({ code: 'RELAY_APPROVALS_FULL' }, access.resolution, request, {
      status: 429,
    })
  if (created.status !== 201) return workspaceUnavailableResponse(request, 503)
  return workspaceJsonResponse(await created.json(), access.resolution, request, { status: 201 })
}

/**
 * Removes an approval request once the primary device answered it: the member's own, or, for a
 * workspace manager, any member's named with `?principal=`.
 */
export async function handlePiDeviceRelaySessionApproval(
  request: Request,
  params: Readonly<{ workspaceId: string; requestId: string }>,
  dependencies: RelayRouteDependencies = {}
): Promise<Response> {
  const access = await relayAccess(request, params.workspaceId, dependencies, 'workspace.read')
  if (access instanceof Response) return access
  if (!REQUEST_ID.test(params.requestId)) return workspaceInvalidRequestResponse(request)
  const named = new URL(request.url).searchParams.get('principal')
  if (named !== null && !USER_PRINCIPAL.test(named)) return workspaceInvalidRequestResponse(request)
  const principalId = named ?? access.principalId
  if (principalId !== access.principalId && !(await managesWorkspace(access, params.workspaceId)))
    return workspaceUnavailableResponse(request)
  const closed = await relayObject(
    access.namespace,
    access.workspaceId,
    `/session-approvals?principal=${encodeURIComponent(principalId)}&request=${params.requestId}`,
    { method: 'DELETE' }
  )
  if (closed.status === 404) return workspaceUnavailableResponse(request, 404)
  if (closed.status !== 204) return workspaceUnavailableResponse(request, 503)
  return workspaceJsonResponse({ closed: true }, access.resolution, request)
}

/**
 * The intent of a turn the signed-in member admitted, for that member's session to hand to the
 * machine inside a sealed command. Only the turn's own author reads it, and only while the turn is
 * unfenced and its intent lifetime lasts. The machine sets the audience itself.
 */
export async function handlePiDeviceRelayLeadIntent(
  request: Request,
  params: Readonly<{ workspaceId: string; intentId: string }>,
  dependencies: RelayRouteDependencies & Readonly<{ now?: () => number }> = {}
): Promise<Response> {
  const access = await relayAccess(request, params.workspaceId, dependencies)
  if (access instanceof Response) return access
  if (!UUID.test(params.intentId)) return workspaceUnavailableResponse(request)
  const handover = await withCurrentLeadTurnProduct(
    applicationDatabase(),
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
        ...(product.conversationProjectId
          ? { conversationProjectId: product.conversationProjectId }
          : {}),
      }
    }
  ).catch((error: unknown) => {
    // An intent that is no longer current evidence (its lead was re-pinned, its audience or topic
    // changed) is not handed out: the same refusal as one that does not exist, never a 500.
    if (error instanceof Error && LEAD_TURN_REFUSALS.has(error.message)) return undefined
    throw error
  })
  if (!handover) return workspaceUnavailableResponse(request, 404)
  return workspaceJsonResponse(handover, access.resolution, request, {
    headers: { 'cache-control': 'private, no-store' },
  })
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
 * machine's signed answers; Adea attests each against the keyring the first paired machine signed,
 * then runs the same lead runtime it always has with those answers as the Control Plane's. It
 * never opens a sealed payload, and a session cannot record a state its machine did not sign.
 */
export async function handleLeadTurnRelay(
  request: Request,
  params: Readonly<{ workspaceId: string; intentId: string; step: string }>,
  dependencies: RelayRouteDependencies & Readonly<{ now?: () => number }> = {}
): Promise<Response> {
  const access = await relayAccess(request, params.workspaceId, dependencies)
  if (access instanceof Response) return access
  const operation = RELAY_LEAD_TURN_STEPS.find((step) => step === params.step)
  if (!operation || !UUID.test(params.intentId)) return workspaceUnavailableResponse(request)
  const text = await request.text()
  const body = text.length <= PI_DEVICE_RELAY_MAX_ENVELOPE * 2 ? routingFields(text) : null
  if (!body) return workspaceInvalidRequestResponse(request)
  const stored = await relayObject(access.namespace, access.workspaceId, '/keyring')
  const keyring = stored.status === 200 ? routingFields(await stored.text()) : null
  const database = applicationDatabase()
  const nodes = await listRuntimeNodesForUser(database, params.workspaceId)
  const now = dependencies.now?.() ?? Date.now()
  const attested = await attestedLeadAnswers({
    answers: body.answers,
    keyring,
    primary: relayPrimaryDevice(nodes),
    deviceIds: new Set(
      nodes
        .filter((node) => node.pairingState === 'paired' && node.controlPlaneRuntimeNodeRefId)
        .map((node) => node.controlPlaneRuntimeNodeRefId!)
    ),
    workspaceId: access.workspaceId,
    now: new Date(now),
  })
  if (!attested) return workspaceInvalidRequestResponse(request)
  const scope = {
    workspaceId: params.workspaceId,
    intentId: params.intentId,
    userId: access.resolution.principal.userId,
  }
  // A turn runs on the machine that prepared it for its whole life. An answer from any other
  // machine is refused, never recorded as this turn's: retrying elsewhere is a new turn.
  const bound = await readLeadTurnRuntime(database, params.workspaceId, params.intentId, {
    kind: 'user',
    userId: scope.userId,
  }).catch(() => undefined)
  if (bound?.runtimeNodeRefId && bound.runtimeNodeRefId !== attested.deviceId)
    return workspaceJsonResponse(
      { code: 'LEAD_TURN_MACHINE_MISMATCH' },
      access.resolution,
      request,
      { status: 409 }
    )
  const consumedRefusals = new Set<string>()
  const service = createLeadTurnProduct(database, {
    ...leadTurnDependencies(
      access.workspaceId,
      relayedLeadCall(attested.answers, (key) => consumedRefusals.add(key)),
      undefined,
      () => now
    ),
    runtimeNodeRefId: attested.deviceId,
  })
  const page = operation === 'children' ? childrenPage(body.page) : null
  // Persist only attested final refusals, after publication work has committed or rolled back.
  const retainRefusals = async () => {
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
      await retainLeadPublicationRefusal(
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
      retained++
    }
    return retained
  }
  try {
    // The page and child are the ones the session asked its machine about; the runtime checks the
    // signed answer against them.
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
        ? afterSequence !== null && (await service.progress(scope, afterSequence))
        : operation === 'children'
          ? page && (await service.children(scope, page))
          : operation === 'child-target'
            ? delegationId && (await service.childTarget(scope, delegationId))
            : operation === 'child-cancel'
              ? delegationId && (await service.childCancel(scope, delegationId))
              : operation === 'child-publication'
                ? await service.publishChildren(scope)
                : { leadTurn: await service[operation](scope) }
    if (!payload) return workspaceInvalidRequestResponse(request)
    const retained = await retainRefusals()
    const projected =
      retained && operation === 'status' ? { leadTurn: await service.snapshot(scope) } : payload
    return workspaceJsonResponse(projected, access.resolution, request, {
      headers: { 'cache-control': 'private, no-store' },
    })
  } catch {
    // The publication transaction has unwound. A separate authorized transaction retains
    // final evidence; failure to retain it must never be reported as a durable outcome.
    try {
      if (await retainRefusals())
        return workspaceJsonResponse(
          { code: 'PUBLICATION_WITHHELD', retained: true },
          access.resolution,
          request,
          { status: 409, headers: { 'cache-control': 'private, no-store' } }
        )
    } catch {
      /* Fail closed, including revoked authority or a changed binding. */
    }
    return workspaceUnavailableResponse(request)
  }
}

function relayAnswer(
  answer: { status: number; body: string },
  resolution: Parameters<typeof workspaceJsonResponse>[1],
  request: Request
) {
  return workspaceJsonResponse(parsed(answer.body), resolution, request, { status: answer.status })
}
