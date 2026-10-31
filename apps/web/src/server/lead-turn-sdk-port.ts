import { ControlApiOperations, ControlPlaneClient } from '@adea-ai/sdk'
import { isRecord } from './control-plane-client'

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
  childTargetSupported?: boolean
  childTargetResponseSchema?: Readonly<{ parse(value: unknown): unknown }> | null
  childrenSupported?: boolean
  childCancelSupported?: boolean
  childPublicationSupported?: boolean
  supported: boolean
  preparationSchema: Readonly<{ parse(value: unknown): unknown }> | null
  lookupResponseSchema: Readonly<{ parse(value: unknown): unknown }> | null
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
/** What the installed SDK supports, from its exported schemas and methods. */
export const installedLeadSdkPort: LeadSdkPort = {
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
}

/**
 * Checks one lead SDK answer against the installed SDK's response schema. A relayed answer comes
 * from the device itself, attested by its signature.
 */
export function parseLeadSdkResponse(method: LeadSdkMethod, raw: unknown): unknown {
  const contract = operation(method)
  if (!contract) throw new Error('RUNTIME_UNAVAILABLE')
  return parser(contract.responseSchema)!.parse(raw)
}
