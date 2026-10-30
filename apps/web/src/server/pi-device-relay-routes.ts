import 'server-only'

import { controlPlaneScopeIds, readRuntimeNode, RuntimeNodeError } from '@adea-ai/db'
import { PI_DEVICE_RELAY_MAX_ENVELOPE } from '@adea-ai/types/pi-device-relay'

import { applicationDatabase } from './database'
import { guardDesktopWorkspaceRequest } from './desktop-workspace'
import { publishRelayKeyring, relayEnvelope, type RelayNamespace } from './pi-device-relay'
import { workerBindings } from './worker-bindings'
import { authorizeWorkspace } from './workspace-authorization'
import { resolveWorkspacePrincipal } from './workspace-principal'
import {
  workspaceInvalidRequestResponse,
  workspaceJsonResponse,
  workspaceUnavailableResponse,
} from './workspace-response'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu

type RelayRouteDependencies = Readonly<{ namespace?: RelayNamespace | undefined }>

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
  const answer = await relayEnvelope(namespace, scope.workspaceId, targetDeviceId, envelope)
  if (!answer)
    return workspaceJsonResponse({ code: 'RELAY_DEVICE_OFFLINE' }, resolution, request, {
      status: 409,
    })
  return relayAnswer(answer, resolution, request)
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
  const rejected = guardDesktopWorkspaceRequest(request)
  if (rejected) return rejected
  if (!UUID.test(params.workspaceId)) return workspaceUnavailableResponse(request)
  const resolution = await resolveWorkspacePrincipal(request)
  if (!resolution) return workspaceUnavailableResponse(request, 401)
  if (
    !(await authorizeWorkspace(resolution.principal, 'runtime.invoke', params.workspaceId)).allowed
  )
    return workspaceUnavailableResponse(request)
  const namespace = dependencies.namespace ?? workerBindings()?.PI_DEVICE_RELAY
  if (!namespace) return workspaceUnavailableResponse(request, 503)
  const keyring = await readBody(request)
  const fields = keyring === null ? null : routingFields(keyring)
  if (keyring === null || !fields) return workspaceInvalidRequestResponse(request)
  const scope = await controlPlaneScopeIds(applicationDatabase(), {
    workspaceId: params.workspaceId,
  })
  if (!scope || fields.workspaceId !== scope.workspaceId)
    return workspaceInvalidRequestResponse(request)
  const answer = await publishRelayKeyring(namespace, scope.workspaceId, keyring)
  // No machine is connected: the keyring is kept and handed to the machine when it connects.
  if (!answer)
    return workspaceJsonResponse({ delivered: false }, resolution, request, { status: 202 })
  return relayAnswer(answer, resolution, request)
}

function relayAnswer(
  answer: { status: number; body: string },
  resolution: Parameters<typeof workspaceJsonResponse>[1],
  request: Request
) {
  let body: unknown = null
  try {
    body = answer.body === '' ? null : JSON.parse(answer.body)
  } catch {
    body = null
  }
  return workspaceJsonResponse(body, resolution, request, { status: answer.status })
}
