import { expect, test } from 'bun:test'
import {
  createLeadTurnRuntime,
  type LeadRuntimeAdapter,
  type LeadRuntimeStore,
} from '../src/server/lead-turn-runtime'
import { createLeadTurnSdkAdapter } from '../src/server/lead-turn-sdk-adapter'
import { installedLeadSdkPort } from '../src/server/lead-turn-sdk-port'

const intentId = '65a15864-a6b7-4c9c-9be3-cde31d9b3b8d'
const scope = { workspaceId: 'workspace', intentId, userId: 'owner' }
const authority = {
  ...scope,
  messageId: 'message',
  controlPlaneWorkspaceId: `wsp_${'0'.repeat(26)}`,
  originalActorRef: `user:${intentId}` as const,
}
const receipt = {
  schemaVersion: 'pi-lead-dispatch/v1',
  intentId,
  dispatchId: `dispatch_${'a'.repeat(32)}`,
  executionId: `exe_${'0'.repeat(26)}`,
  attemptId: `att_${'0'.repeat(26)}`,
  runtimeSessionId: `ses_${'0'.repeat(26)}`,
}
const delegationId = `dlg_${'0'.repeat(26)}`
const child = (state: 'running' | 'cancelled' = 'cancelled') => ({
  delegationId,
  childExecutionId: `exe_${'1'.repeat(26)}`,
  childAttemptId: `att_${'1'.repeat(26)}`,
  role: 'researcher',
  state,
  awaitingInput: false,
  stopRequested: true,
  acceptedAt: '2026-10-17T00:00:00Z',
  updatedAt: '2026-10-17T00:01:00Z',
  revision: 2,
  ...(state === 'cancelled'
    ? { outcome: { state: 'cancelled', publication: { status: 'pending' } } }
    : {}),
})
const now = new Date('2026-10-30T16:00:00.000Z')
const effect = async () => {
  throw new Error('unexpected effect')
}

function fixture(
  respond: (dispatchId: string, delegation: string, issuedAt: string) => Promise<unknown>
) {
  const purposes: string[] = []
  const calls: unknown[][] = []
  let dispatched = true
  const store: LeadRuntimeStore = {
    async authorize(_scope, purpose) {
      purposes.push(purpose)
      return authority
    },
    async read() {
      return (
        dispatched
          ? { ...receipt, messageId: 'message', state: 'running' }
          : { messageId: 'message', state: 'blocked' }
      ) as never
    },
    prepare: effect,
    pending: effect,
    observe: effect,
    recover: effect,
    cancelRequested: effect,
    publish: effect,
  }
  const adapter: LeadRuntimeAdapter = {
    dispatch: effect,
    status: effect,
    progress: effect,
    // Stopping one job never reaches the lead's own cancel.
    cancel: effect,
    async childCancel(_authority, dispatchId, delegation, issuedAt) {
      calls.push([dispatchId, delegation, issuedAt])
      return respond(dispatchId, delegation, issuedAt)
    },
  }
  return {
    service: createLeadTurnRuntime({ store, adapter, now: () => now }),
    purposes,
    calls,
    undispatch: () => {
      dispatched = false
    },
  }
}

test('cancelling one job uses cancel authority, names the exact child and leaves the lead running', async () => {
  const f = fixture(async () => ({ ...receipt, child: child(), attributed: true }))
  const result = await f.service.childCancel(scope, delegationId)
  expect(f.calls).toEqual([[receipt.dispatchId, delegationId, now.toISOString()]])
  expect(f.purposes[0]).toBe('cancel')
  expect(result.childCancel).toEqual({
    availability: 'available',
    attributed: true,
    child: expect.objectContaining({ delegationId, state: 'cancelled', stopRequested: true }),
  })
  expect(result.leadTurn.state).toBe('running')
})

test('a cancel owned by another command is reported as not attributed', async () => {
  const f = fixture(async () => ({ ...receipt, child: child('running'), attributed: false }))
  const result = await f.service.childCancel(scope, delegationId)
  expect(result.childCancel).toMatchObject({ availability: 'available', attributed: false })
})

test('a transport failure is an unknown outcome, never a refusal', async () => {
  const f = fixture(async () => {
    throw new Error('network')
  })
  expect((await f.service.childCancel(scope, delegationId)).childCancel).toEqual({
    availability: 'unavailable',
    reasonCode: 'OUTCOME_UNKNOWN',
  })
})

test('a response for another child, dispatch or malformed child is rejected', async () => {
  for (const response of [
    { ...receipt, child: { ...child(), delegationId: `dlg_${'1'.repeat(26)}` }, attributed: true },
    { ...receipt, dispatchId: `dispatch_${'b'.repeat(32)}`, child: child(), attributed: true },
    { ...receipt, child: { ...child(), outcome: undefined }, attributed: true },
  ]) {
    const f = fixture(async () => response)
    expect((await f.service.childCancel(scope, delegationId)).childCancel).toEqual({
      availability: 'unavailable',
      reasonCode: 'RUNTIME_RESPONSE_INVALID',
    })
  }
})

test('an undispatched turn and an invalid delegation never reach the control plane', async () => {
  const f = fixture(async () => ({ ...receipt, child: child(), attributed: true }))
  f.undispatch()
  expect((await f.service.childCancel(scope, delegationId)).childCancel).toEqual({
    availability: 'unavailable',
    reasonCode: 'NOT_DISPATCHED',
  })
  await expect(f.service.childCancel(scope, 'dlg_bad')).rejects.toThrow()
  expect(f.calls).toEqual([])
})

test('a control plane without the child-cancel operation leaves the control unavailable', async () => {
  const service = createLeadTurnRuntime({
    store: {
      authorize: async () => authority,
      read: async () => ({ ...receipt, messageId: 'message', state: 'running' }) as never,
    } as unknown as LeadRuntimeStore,
    adapter: createLeadTurnSdkAdapter({
      workspaceId: authority.controlPlaneWorkspaceId,
      dispatch: async () => undefined,
      status: async () => undefined,
      progress: async () => undefined,
      cancel: async () => undefined,
    }),
  })
  expect((await service.childCancel(scope, delegationId)).childCancel).toEqual({
    availability: 'unavailable',
    reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE',
  })
})

test('the installed SDK exposes the child-cancel operation', () => {
  expect(installedLeadSdkPort.childCancelSupported).toBe(true)
  expect(installedLeadSdkPort.supported).toBe(true)
})
