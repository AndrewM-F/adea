import { configuredLeadExecutionTarget } from './lead-execution-target'
import {
  adminCorrelation,
  commandEnvelope,
  isRecord,
  readEnvelope,
  scopedAdminCredential,
  type ControlPlaneHopDependencies,
} from './control-plane-client'
import type { ControlPlaneServiceScope } from './control-plane-credential'
import { LeadRuntimeRefusal, leadReadinessReason } from './lead-runtime-refusal'
import { createLeadTurnSdkAdapter } from './lead-turn-sdk-adapter'
import {
  installedLeadSdkPort,
  LEAD_CHILD_REMOTE_REFERENCE_CONTRACT_VERSION,
  LEAD_CHILD_REMOTE_OWNER_CONTRACT_VERSION,
  type LeadSdkMethod,
  type LeadSdkPort,
} from './lead-turn-sdk-port'
import type { LeadTurnProductDependencies } from './lead-turn-product'

/** One lead SDK call: an envelope's method, operation, parameters and the scope it needs. */
export type LeadSdkCall = (
  method: LeadSdkMethod,
  operation: string,
  parameters: Record<string, unknown>,
  serviceScope: ControlPlaneServiceScope,
  key?: string,
  issuedAt?: string
) => Promise<unknown>

/** An operator must configure the real CP product/profile/current-authority ports first.
 * This opt-in does not create service grants or install credentials. Missing released APIs stay blocked. */
export async function createConfiguredLeadTurnDependencies(
  dependencies: ControlPlaneHopDependencies,
  request?: Request,
  port: LeadSdkPort = installedLeadSdkPort
): Promise<LeadTurnProductDependencies> {
  const environment = dependencies.environment ?? process.env
  if (
    !configuredLeadExecutionTarget(environment) ||
    !port.supported ||
    !port.preparationSchema ||
    !port.lookupResponseSchema
  )
    return {}
  const scope = await dependencies.resolveControlPlaneScope()
  if (!scope || scope.projectId !== undefined) return {}
  const correlation = adminCorrelation(request, dependencies.now?.() ?? Date.now())
  const invoke: LeadSdkCall = async (
    method,
    operation,
    parameters,
    serviceScope,
    key,
    issuedAt
  ) => {
    // The publication callback runs with DB locks and must not acquire another pool connection.
    // Runtime authorization supplies the current mapping; adapter checks it against this captured scope.
    const credential = await scopedAdminCredential([serviceScope], {
      ...dependencies,
      resolveControlPlaneScope: async () => scope,
    })
    if (credential.workspaceId !== scope.workspaceId || credential.projectId !== undefined)
      throw new Error('RUNTIME_RESPONSE_INVALID')
    const now = dependencies.now?.() ?? Date.now()
    const body = key
      ? commandEnvelope(credential, correlation, {
          operation,
          idempotencyKey: key,
          payload: parameters,
          now,
          ...(issuedAt ? { issuedAt } : {}),
        })
      : readEnvelope(credential, correlation, operation, parameters, now)
    // Only the existing child-target read opts in; every other envelope retains global 3.0.
    return port.invoke(
      method,
      credential,
      method === 'getPiDurableLeadChildTarget' && port.childRemoteOwnerSupported
        ? { ...body, contractVersion: LEAD_CHILD_REMOTE_OWNER_CONTRACT_VERSION }
        : method === 'getPiDurableLeadChildTarget' && port.childRemoteSessionSupported
          ? { ...body, contractVersion: LEAD_CHILD_REMOTE_REFERENCE_CONTRACT_VERSION }
          : body,
      dependencies
    )
  }
  return leadTurnDependencies(scope.workspaceId, invoke, port, dependencies.now)
}

/**
 * The lead runtime's adapter and confirmed-start check over `invoke`, for the Control Plane
 * workspace `workspaceId`. Every answer is checked here the same way, whoever carried the call.
 */
export function leadTurnDependencies(
  workspaceId: string,
  invoke: LeadSdkCall,
  port: LeadSdkPort = installedLeadSdkPort,
  clock?: () => number
): LeadTurnProductDependencies {
  const preparationSchema = port.preparationSchema
  const lookupResponseSchema = port.lookupResponseSchema
  if (!port.supported || !preparationSchema || !lookupResponseSchema) return {}
  const now = () => clock?.() ?? Date.now()
  async function dispatchData(
    method: LeadSdkMethod,
    operation: string,
    parameters: Record<string, unknown>,
    serviceScope: ControlPlaneServiceScope,
    key?: string,
    issuedAt?: string
  ) {
    // The installed SDK validates the complete response envelope. Runtime transport
    // consumes its data projection; prepare and lookup have their own full-envelope decoders.
    const response = await invoke(method, operation, parameters, serviceScope, key, issuedAt)
    if (
      !isRecord(response) ||
      !isRecord(response.data) ||
      response.data.schemaVersion !== 'pi-lead-dispatch/v1'
    )
      throw new Error('RUNTIME_RESPONSE_INVALID')
    return response.data
  }
  async function funding(
    prepared: Parameters<NonNullable<LeadTurnProductDependencies['authorizeConfirmedStart']>>[1]
  ) {
    const response = await invoke(
      'getModelSelectionFunding',
      'model-selection.funding.get',
      {
        executionId: prepared.executionId,
        attemptId: prepared.attemptId,
        selectionRef: prepared.selectionRef,
        selectionRevision: prepared.selectionRevision,
      },
      'credential:read'
    )
    if (!isRecord(response) || !isRecord(response.data) || !isRecord(response.data.funding))
      throw new Error('RUNTIME_RESPONSE_INVALID')
    const value = response.data.funding
    // A blocked read names the current reason; keep that bounded fact instead of a generic failure.
    if (value.state === 'blocked' && value.workspaceId === workspaceId) {
      const reason = leadReadinessReason(value.reasonCode)
      if (reason) throw new LeadRuntimeRefusal(reason)
    }
    if (
      value.state !== 'ready' ||
      value.workspaceId !== workspaceId ||
      typeof value.expiresAt !== 'string' ||
      !Number.isFinite(Date.parse(value.expiresAt)) ||
      Date.parse(value.expiresAt) <= now()
    )
      throw new Error('RUNTIME_UNAVAILABLE')
    for (const key of ['executionId', 'attemptId', 'selectionRef', 'selectionRevision'] as const)
      if (value[key] !== prepared[key]) throw new Error('RUNTIME_RESPONSE_INVALID')
  }
  const adapter = createLeadTurnSdkAdapter(
    {
      workspaceId,
      preparationSchema,
      lookupResponseSchema,
      prepare: (intentId, issuedAt) =>
        invoke(
          'preparePiDurableLead',
          'pi-durable.lead.prepare',
          { intentId },
          'execution:accept',
          `lead-prepare:${intentId}`,
          issuedAt
        ),
      lookup: (intentId) =>
        invoke('lookupPiDurableLead', 'pi-durable.lead.lookup', { intentId }, 'execution:read'),
      dispatch: (intentId, preparationRef, issuedAt) =>
        dispatchData(
          'dispatchPiDurableLead',
          'pi-durable.lead.dispatch',
          { intentId, preparationRef },
          'execution:accept',
          `lead-turn:${intentId}`,
          issuedAt
        ),
      ...(port.childrenSupported
        ? {
            children: async (dispatchId, page) => {
              const response = await invoke(
                'getPiDurableLeadChildren',
                'pi-durable.lead.children',
                { dispatchId, ...page },
                'execution:read'
              )
              if (!isRecord(response) || !isRecord(response.data))
                throw new Error('RUNTIME_RESPONSE_INVALID')
              return response.data
            },
          }
        : {}),
      ...(port.childCancelSupported
        ? {
            // One command per request instant. CP keeps the cancellation idempotent per child, so
            // a later request for a child already cancelling reports `attributed: false`.
            childCancel: async (dispatchId: string, delegationId: string, issuedAt: string) => {
              const response = await invoke(
                'cancelPiDurableLeadChild',
                'pi-durable.lead.child-cancel',
                { dispatchId, delegationId },
                'execution:cancel',
                `lead-child-cancel:${dispatchId}:${delegationId}:${Date.parse(issuedAt)}`,
                issuedAt
              )
              if (!isRecord(response) || !isRecord(response.data))
                throw new Error('RUNTIME_RESPONSE_INVALID')
              return response.data
            },
          }
        : {}),
      ...(port.childTargetSupported && port.childTargetResponseSchema
        ? {
            childTarget: (dispatchId: string, delegationId: string) =>
              invoke(
                'getPiDurableLeadChildTarget',
                'pi-durable.lead.child-target',
                { dispatchId, delegationId },
                'execution:read'
              ),
            childTargetResponseSchema: port.childTargetResponseSchema,
          }
        : {}),
      ...(port.childPublicationSupported
        ? {
            childPublicationCurrent: (dispatchId, preparationRef, delegationId) =>
              invoke(
                'getPiDurableChildPublication',
                'pi-durable.child.publication.current',
                { dispatchId, preparationRef, delegationId },
                'execution:read'
              ),
          }
        : {}),
      status: (dispatchId) =>
        dispatchData(
          'getPiDurableLeadStatus',
          'pi-durable.lead.status',
          { dispatchId },
          'execution:read'
        ),
      progress: (dispatchId, afterSequence) =>
        dispatchData(
          'getPiDurableLeadProgress',
          'pi-durable.lead.progress',
          { dispatchId, afterSequence },
          'execution:read'
        ),
      cancel: (dispatchId, issuedAt) =>
        dispatchData(
          'cancelPiDurableLead',
          'pi-durable.lead.cancel',
          { dispatchId },
          'execution:cancel',
          `lead-cancel:${dispatchId}`,
          issuedAt
        ),
    },
    async (expected) => {
      // Called inside Adea's current actor/audience transaction. CP MUST NOT call back into Adea here.
      const response = await invoke(
        'getPiDurableLeadPublication',
        'pi-durable.lead.publication.current',
        {
          dispatchId: expected.dispatchId,
          preparationRef: expected.preparationRef,
        },
        'execution:read'
      )
      if (!isRecord(response) || !isRecord(response.data) || !isRecord(response.data.publication))
        throw new Error('RUNTIME_RESPONSE_INVALID')
      const value = response.data.publication
      for (const key of [
        'intentId',
        'dispatchId',
        'preparationRef',
        'executionId',
        'attemptId',
        'runtimeSessionId',
        'selectionRef',
        'selectionRevision',
        'resultContentDigest',
      ] as const)
        if (value[key] !== expected[key]) throw new Error('RUNTIME_RESPONSE_INVALID')
      if (
        value.workspaceId !== workspaceId ||
        value.canonicalActorPrincipalId !== expected.originalActorRef ||
        !Number.isSafeInteger(value.authorityRevision) ||
        (value.authorityRevision as number) < 1 ||
        typeof value.expiresAt !== 'string' ||
        !Number.isFinite(Date.parse(value.expiresAt)) ||
        Date.parse(value.expiresAt) <= now()
      )
        throw new Error('RUNTIME_RESPONSE_INVALID')
    }
  )
  return {
    adapter,
    async authorizeConfirmedStart(authority, prepared) {
      if (authority.controlPlaneWorkspaceId !== workspaceId || prepared.workspaceId !== workspaceId)
        throw new Error('RUNTIME_RESPONSE_INVALID')
      await funding(prepared)
      // CP retains an immutable full payer confirmation per attempt; dispatch rechecks it before start/send.
      return prepared
    },
  }
}
