import {
  ControlApiOperations,
  ControlPlaneClient,
  ControlPlaneClientError,
  PublicContractManifest,
} from '@adea-ai/sdk'
import { isRecord, type ControlPlaneHopDependencies } from './control-plane-client'
import type { ControlPlaneCredential } from './control-plane-credential'
import { LeadRuntimeRefusal, leadRefusalReason } from './lead-runtime-refusal'
import { controlPlaneOrigin } from './control-plane-origin'
import { PI_DEVICE_RELAY_BASE_URL, PiDeviceOffline, piDeviceRelayFetch } from './pi-device-relay'
import { workerBindings } from './worker-bindings'

export const LEAD_SDK_METHODS = [
  'preparePiDurableLead',
  'lookupPiDurableLead',
  'dispatchPiDurableLead',
  'getPiDurableLeadStatus',
  'getPiDurableLeadProgress',
  'cancelPiDurableLead',
  'getPiDurableLeadPublication',
  'getModelSelectionFunding',
  'getPiDurableLeadChildren',
  'getPiDurableLeadChildTarget',
  'getPiDurableChildPublication',
  'cancelPiDurableLeadChild',
] as const
export type LeadSdkMethod = (typeof LEAD_SDK_METHODS)[number]
export type LeadSdkPort = Readonly<{
  childRemoteSessionSupported?: boolean
  childRemoteOwnerSupported?: boolean
  childTargetSupported?: boolean
  childTargetResponseSchema?: Readonly<{ parse(value: unknown): unknown }> | null
  childrenSupported?: boolean
  childCancelSupported?: boolean
  childPublicationSupported?: boolean
  supported: boolean
  preparationSchema: Readonly<{ parse(value: unknown): unknown }> | null
  lookupResponseSchema: Readonly<{ parse(value: unknown): unknown }> | null
  invoke(
    method: LeadSdkMethod,
    credential: ControlPlaneCredential,
    body: Record<string, unknown>,
    dependencies: ControlPlaneHopDependencies
  ): Promise<unknown>
}>
function operation(method: LeadSdkMethod) {
  const value: unknown = Reflect.get(ControlApiOperations, method)
  if (
    !isRecord(value) ||
    typeof value.operation !== 'string' ||
    !isRecord(value.requestSchema) ||
    typeof value.requestSchema.parse !== 'function' ||
    !isRecord(value.responseSchema) ||
    typeof value.responseSchema.parse !== 'function'
  )
    return null
  return value
}
function parser(value: unknown): Readonly<{ parse(value: unknown): unknown }> | null {
  if (!isRecord(value) || typeof value.parse !== 'function') return null
  return {
    parse: (input) => Reflect.apply(value.parse as Function, value, [input]),
  }
}
const preparationResponse = operation('preparePiDurableLead')?.responseSchema
const preparationShape = isRecord(preparationResponse) ? preparationResponse.shape : undefined
export const LEAD_CHILD_REMOTE_REFERENCE_CONTRACT_VERSION = Object.freeze({ major: 3, minor: 2 })
export const LEAD_CHILD_REMOTE_OWNER_CONTRACT_VERSION = Object.freeze({ major: 3, minor: 3 })
const childTargetOperation = operation('getPiDurableLeadChildTarget')
const childTargetResponse = childTargetOperation?.responseSchema
const childTargetData =
  isRecord(childTargetResponse) && isRecord(childTargetResponse.shape)
    ? childTargetResponse.shape.data
    : undefined
const childTargetShape = isRecord(childTargetData) ? childTargetData.shape : undefined
/** Capability detection is not publication/provenance proof. Dependency adoption still requires
 * the independently verified released tuple and unchanged strict package/source qualification. */
const installedRemoteReference = Boolean(
  PublicContractManifest.current.major === 3 &&
  PublicContractManifest.current.minor >= 2 &&
  isRecord(childTargetShape) &&
  parser(childTargetShape.remoteSessionReference) &&
  parser(childTargetShape.remoteSessionReferenceUnavailableReason)
)
/** Activation uses actual exported SDK schemas and methods, never an endpoint fallback. */
export const installedLeadSdkPort: LeadSdkPort = {
  childRemoteOwnerSupported: Boolean(
    PublicContractManifest.current.major === 3 &&
    PublicContractManifest.current.minor >= 3 &&
    isRecord(childTargetShape) &&
    parser(childTargetShape.remoteOwnerObservation) &&
    parser(childTargetShape.remoteOwnerObservationUnavailableReason) &&
    childTargetOperation &&
    typeof Reflect.get(ControlPlaneClient.prototype, 'getPiDurableLeadChildTarget') === 'function'
  ),
  childRemoteSessionSupported: Boolean(
    installedRemoteReference &&
    childTargetOperation &&
    typeof Reflect.get(ControlPlaneClient.prototype, 'getPiDurableLeadChildTarget') === 'function'
  ),
  childPublicationSupported: Boolean(
    operation('getPiDurableChildPublication') &&
    typeof Reflect.get(ControlPlaneClient.prototype, 'getPiDurableChildPublication') === 'function'
  ),
  childTargetSupported: Boolean(
    operation('getPiDurableLeadChildTarget') &&
    typeof Reflect.get(ControlPlaneClient.prototype, 'getPiDurableLeadChildTarget') === 'function'
  ),
  childTargetResponseSchema: parser(operation('getPiDurableLeadChildTarget')?.responseSchema),
  childrenSupported: Boolean(
    operation('getPiDurableLeadChildren') &&
    typeof Reflect.get(ControlPlaneClient.prototype, 'getPiDurableLeadChildren') === 'function'
  ),
  childCancelSupported: Boolean(
    operation('cancelPiDurableLeadChild') &&
    typeof Reflect.get(ControlPlaneClient.prototype, 'cancelPiDurableLeadChild') === 'function'
  ),
  supported: LEAD_SDK_METHODS.filter(
    (method) =>
      method !== 'getPiDurableLeadChildren' &&
      method !== 'getPiDurableLeadChildTarget' &&
      method !== 'getPiDurableChildPublication' &&
      method !== 'cancelPiDurableLeadChild'
  ).every(
    (method) =>
      operation(method) && typeof Reflect.get(ControlPlaneClient.prototype, method) === 'function'
  ),
  preparationSchema: parser(isRecord(preparationShape) ? preparationShape.data : undefined),
  lookupResponseSchema: parser(operation('lookupPiDurableLead')?.responseSchema),
  async invoke(method, credential, body, dependencies) {
    const contract = operation(method)
    if (
      !contract ||
      body.workspaceId !== credential.workspaceId ||
      body.operation !== contract.operation
    )
      throw new Error('RUNTIME_UNAVAILABLE')
    // A machine serving this workspace takes the call over the relay. Only when the relay could
    // not hand the call to any machine does it go to the Control Plane origin instead.
    const relay =
      dependencies.piDeviceRelay === undefined
        ? workerBindings()?.PI_DEVICE_RELAY
        : dependencies.piDeviceRelay
    if (relay) {
      try {
        return await callLeadSdk(
          contract,
          method,
          credential,
          body,
          new URL(PI_DEVICE_RELAY_BASE_URL),
          piDeviceRelayFetch(relay, credential.workspaceId)
        )
      } catch (error) {
        if (!(error instanceof PiDeviceOffline)) throw error
      }
    }
    const environment = dependencies.environment ?? process.env
    const origin = controlPlaneOrigin(environment, 'pi')
    if (!origin) throw new Error('RUNTIME_UNAVAILABLE')
    const url = new URL(origin)
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== '/' ||
      (url.protocol !== 'https:' &&
        (environment.NODE_ENV === 'production' ||
          url.protocol !== 'http:' ||
          !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    )
      throw new Error('RUNTIME_UNAVAILABLE')
    return callLeadSdk(contract, method, credential, body, url, dependencies.fetch ?? fetch)
  },
}

/** One lead SDK call against a base URL, with the response bound to the request it answers. */
async function callLeadSdk(
  contract: NonNullable<ReturnType<typeof operation>>,
  method: LeadSdkMethod,
  credential: ControlPlaneCredential,
  body: Record<string, unknown>,
  url: URL,
  fetchImpl: typeof fetch
): Promise<unknown> {
  const requestSchema = parser(contract.requestSchema)!
  const responseSchema = parser(contract.responseSchema)!
  const client = new ControlPlaneClient({
    baseUrl: url,
    credential: credential.token,
    fetch: fetchImpl,
    timeoutMs: 5_000,
  })
  const methodFunction: unknown = Reflect.get(client, method)
  if (typeof methodFunction !== 'function') throw new Error('RUNTIME_UNAVAILABLE')
  let raw: unknown
  try {
    raw = await Reflect.apply(methodFunction, client, [requestSchema.parse(body)])
  } catch (error) {
    // A refusal may carry only the agreed readiness vocabulary; other text never crosses.
    const reason =
      error instanceof ControlPlaneClientError
        ? leadRefusalReason(error, error.requestId === body.requestId)
        : undefined
    if (reason) throw new LeadRuntimeRefusal(reason)
    throw error
  }
  const response = responseSchema.parse(raw)
  if (
    !isRecord(response) ||
    response.requestId !== body.requestId ||
    !isRecord(response.correlation) ||
    !isRecord(body.correlation) ||
    response.correlation.traceId !== body.correlation.traceId
  )
    throw new Error('RUNTIME_RESPONSE_INVALID')
  return response
}

/**
 * Checks one lead SDK answer against the installed SDK's response schema. A relayed answer comes
 * from the device itself, attested by its signature, so it is parsed the same way a direct call is.
 */
export function parseLeadSdkResponse(method: LeadSdkMethod, raw: unknown): unknown {
  const contract = operation(method)
  if (!contract) throw new Error('RUNTIME_UNAVAILABLE')
  return parser(contract.responseSchema)!.parse(raw)
}
