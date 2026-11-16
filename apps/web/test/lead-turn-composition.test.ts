import { expect, test } from 'bun:test'
import { leadTurnDependencies, type LeadSdkCall } from '../src/server/lead-turn-composition'
import { installedLeadSdkPort, type LeadSdkPort } from '../src/server/lead-turn-sdk-port'
import { LeadRuntimeRefusal, leadRefusalReason } from '../src/server/lead-runtime-refusal'
const workspaceId = `wsp_${'0'.repeat(26)}`
const actor = `user:${crypto.randomUUID()}` as const
const authority = {
  workspaceId: crypto.randomUUID(),
  controlPlaneWorkspaceId: workspaceId,
  intentId: crypto.randomUUID(),
  messageId: crypto.randomUUID(),
  originalActorRef: actor,
}
const prepared = {
  workspaceId,
  intentId: authority.intentId,
  executionId: `exe_${'0'.repeat(26)}`,
  attemptId: `att_${'0'.repeat(26)}`,
  selectionRef: `msel_${'a'.repeat(32)}`,
  selectionRevision: 1,
  preparationRef: `prep_${'a'.repeat(32)}`,
  expiresAt: '2100-01-01T00:00:00Z',
}
type Call = Readonly<{
  method: string
  operation: string
  parameters: Record<string, unknown>
  serviceScope: string
  key?: string
  issuedAt?: string
}>

// The lead runtime's checks over a relayed call: `invoke` stands for the machine's attested answers.
function fixture() {
  const calls: Call[] = []
  let funding = { ...prepared, state: 'ready', expiresAt: prepared.expiresAt }
  let publication = {
    ...prepared,
    dispatchId: `dispatch_${'a'.repeat(32)}`,
    runtimeSessionId: `ses_${'0'.repeat(26)}`,
    canonicalActorPrincipalId: actor,
    resultContentDigest: `sha256:${'b'.repeat(64)}`,
    authorityRevision: 1,
  }
  const port: LeadSdkPort = {
    supported: true,
    preparationSchema: { parse: (data) => data },
    lookupResponseSchema: { parse: (data) => data },
  }
  let answer: (call: Call) => unknown = (call) => {
    if (call.method === 'getModelSelectionFunding') return { data: { funding } }
    if (call.method === 'getPiDurableLeadPublication') return { data: { publication } }
    if (call.method === 'dispatchPiDurableLead' || call.method === 'cancelPiDurableLead')
      return {
        data: {
          schemaVersion: 'pi-lead-dispatch/v1',
          dispatchId: publication.dispatchId,
          intentId: authority.intentId,
          executionId: prepared.executionId,
          attemptId: prepared.attemptId,
          runtimeSessionId: publication.runtimeSessionId,
          state: 'running',
          replayed: false,
        },
      }
    return { data: {} }
  }
  const invoke: LeadSdkCall = async (
    method,
    operation,
    parameters,
    serviceScope,
    key,
    issuedAt
  ) => {
    const call = { method, operation, parameters, serviceScope, key, issuedAt }
    calls.push(call)
    return answer(call)
  }
  return {
    calls,
    port,
    compose: (patch: Partial<LeadSdkPort> = {}) =>
      leadTurnDependencies(workspaceId, invoke, { ...port, ...patch }),
    answer: (next: (call: Call) => unknown) => {
      answer = next
    },
    setFunding: (value: typeof funding) => {
      funding = value
    },
    setPublication: (value: typeof publication) => {
      publication = value
    },
    publication,
  }
}

test('an SDK without the lead operations composes nothing and calls nothing', () => {
  const f = fixture()
  expect(f.compose({ supported: false })).toEqual({})
  expect(f.calls).toHaveLength(0)
})

test('a confirmed start rechecks funding, and dispatch names only its references', async () => {
  const f = fixture()
  const composed = f.compose()
  expect(await composed.authorizeConfirmedStart!(authority, prepared)).toEqual(prepared)
  expect(f.calls[0]).toMatchObject({
    method: 'getModelSelectionFunding',
    serviceScope: 'credential:read',
  })
  const dispatched = await composed.adapter!.dispatch(
    authority,
    `lead-turn:${authority.intentId}`,
    prepared
  )
  expect(dispatched).toEqual({
    schemaVersion: 'pi-lead-dispatch/v1',
    dispatchId: f.publication.dispatchId,
    intentId: authority.intentId,
    executionId: prepared.executionId,
    attemptId: prepared.attemptId,
    runtimeSessionId: f.publication.runtimeSessionId,
    state: 'running',
    replayed: false,
  })
  expect(f.calls[1]).toMatchObject({
    method: 'dispatchPiDurableLead',
    serviceScope: 'execution:accept',
    key: `lead-turn:${authority.intentId}`,
    parameters: { intentId: authority.intentId, preparationRef: prepared.preparationRef },
  })
  f.setFunding({ ...prepared, selectionRevision: 2, state: 'ready' })
  await expect(composed.authorizeConfirmedStart!(authority, prepared)).rejects.toThrow(
    'RUNTIME_RESPONSE_INVALID'
  )
  f.setFunding({ ...prepared, state: 'ready', expiresAt: 'invalid' })
  await expect(composed.authorizeConfirmedStart!(authority, prepared)).rejects.toThrow()
})

test('publication requires exact current actor, selection, receipt and unmodified output digest', async () => {
  const f = fixture()
  const composed = f.compose()
  const expected = { ...authority, ...prepared, ...f.publication }
  await composed.adapter!.assertPublicationCurrent!(expected)
  expect(f.calls[0]).toMatchObject({
    serviceScope: 'execution:read',
    parameters: { dispatchId: expected.dispatchId, preparationRef: expected.preparationRef },
  })
  f.setPublication({ ...f.publication, canonicalActorPrincipalId: `user:${crypto.randomUUID()}` })
  await expect(composed.adapter!.assertPublicationCurrent!(expected)).rejects.toThrow(
    'RUNTIME_RESPONSE_INVALID'
  )
  f.setPublication({ ...f.publication, resultContentDigest: `sha256:${'c'.repeat(64)}` })
  await expect(composed.adapter!.assertPublicationCurrent!(expected)).rejects.toThrow(
    'RUNTIME_RESPONSE_INVALID'
  )
  f.setPublication({ ...f.publication, preparationRef: `prep_${'c'.repeat(32)}` })
  await expect(composed.adapter!.assertPublicationCurrent!(expected)).rejects.toThrow(
    'RUNTIME_RESPONSE_INVALID'
  )
})

test('a retried key-bearing command repeats the same issuedAt so CP binds it to the same digest', async () => {
  const f = fixture()
  const composed = f.compose()
  const admitted = { ...authority, admittedAt: '2029-12-31T23:00:00.000Z' }
  await composed.adapter!.prepare!(admitted).catch(() => undefined)
  await composed.adapter!.prepare!(admitted).catch(() => undefined)
  await composed.adapter!.dispatch(admitted, `lead-turn:${authority.intentId}`, prepared)
  await composed.adapter!.dispatch(admitted, `lead-turn:${authority.intentId}`, prepared)
  await composed.adapter!.cancel(
    admitted,
    f.publication.dispatchId,
    `lead-cancel:${f.publication.dispatchId}`,
    '2029-12-31T23:30:00.000Z'
  )
  await composed.adapter!.cancel(
    admitted,
    f.publication.dispatchId,
    `lead-cancel:${f.publication.dispatchId}`,
    '2029-12-31T23:30:00.000Z'
  )
  const keyed = f.calls.filter((call) => call.key !== undefined)
  expect(keyed.map((call) => [call.method, call.issuedAt])).toEqual([
    ['preparePiDurableLead', admitted.admittedAt],
    ['preparePiDurableLead', admitted.admittedAt],
    ['dispatchPiDurableLead', admitted.admittedAt],
    ['dispatchPiDurableLead', admitted.admittedAt],
    ['cancelPiDurableLead', '2029-12-31T23:30:00.000Z'],
    ['cancelPiDurableLead', '2029-12-31T23:30:00.000Z'],
  ])
})

test('a confirmed start refuses funding paid another way than the payer asked for', async () => {
  const f = fixture()
  const composed = f.compose()
  const asked = { ...authority, requestedFundingSource: 'byo_api' as const }
  f.setFunding({ ...prepared, state: 'ready', fundingSource: 'byo_api' } as never)
  expect(await composed.authorizeConfirmedStart!(asked, prepared)).toEqual(prepared)
  for (const fundingSource of ['hq_managed', undefined]) {
    f.setFunding({ ...prepared, state: 'ready', fundingSource } as never)
    await expect(composed.authorizeConfirmedStart!(asked, prepared)).rejects.toThrow(
      'REQUESTED_PAYER_MISMATCH'
    )
  }
  // Without a requested payer, any disclosed funding passes as before.
  f.setFunding({ ...prepared, state: 'ready', fundingSource: 'hq_managed' } as never)
  expect(await composed.authorizeConfirmedStart!(authority, prepared)).toEqual(prepared)
})

test('a blocked funding read at start carries only its bounded readiness reason', async () => {
  const f = fixture()
  const composed = f.compose()
  for (const reasonCode of ['CREDENTIAL_EXPIRED', 'QUOTA_EXHAUSTED', 'WORKSPACE_GRANT_REVOKED']) {
    f.setFunding({ ...prepared, state: 'blocked', reasonCode } as never)
    const error = await composed.authorizeConfirmedStart!(authority, prepared).catch((e) => e)
    expect(error).toBeInstanceOf(LeadRuntimeRefusal)
    expect(error.readinessReason).toBe(reasonCode)
  }
  // Unknown text, READY and another workspace's block never become a named reason.
  for (const blocked of [
    { reasonCode: 'sk-live-provider-text' },
    { reasonCode: 'READY' },
    { reasonCode: 'QUOTA_EXHAUSTED', workspaceId: `wsp_${'1'.repeat(26)}` },
  ]) {
    f.setFunding({ ...prepared, state: 'blocked', ...blocked } as never)
    const error = await composed.authorizeConfirmedStart!(authority, prepared).catch((e) => e)
    expect(error).not.toBeInstanceOf(LeadRuntimeRefusal)
    expect(String(error.message)).toBe('RUNTIME_UNAVAILABLE')
  }
})
const nameRefusal = (patch: Record<string, unknown>, matches = true) =>
  leadRefusalReason(
    {
      code: 'PI_LEAD_MODEL_NOT_READY',
      status: 409,
      retryable: false,
      errorClass: 'conflict',
      reasonCode: 'QUOTA_EXHAUSTED',
      ...patch,
    },
    matches
  )

test('the agreed PI_LEAD_MODEL_NOT_READY refusal keeps only the SDK reason in its vocabulary', () => {
  const unavailable = { status: 503, retryable: true, errorClass: 'runtime_unavailable' }
  expect(nameRefusal({})).toBe('QUOTA_EXHAUSTED')
  expect(nameRefusal({ reasonCode: 'CREDENTIAL_EXPIRED' })).toBe('CREDENTIAL_EXPIRED')
  // READINESS_UNAVAILABLE is the retryable runtime_unavailable 503 with the same code.
  expect(nameRefusal({ ...unavailable, reasonCode: 'READINESS_UNAVAILABLE' })).toBe(
    'READINESS_UNAVAILABLE'
  )
  // An SDK without the field (or with an unusable value) is a known refusal with an unverifiable reason.
  expect(nameRefusal({ reasonCode: undefined })).toBe('READINESS_UNAVAILABLE')
  expect(nameRefusal({ reasonCode: 'sk-live-provider-text' })).toBe('READINESS_UNAVAILABLE')
  expect(nameRefusal({ reasonCode: 'READY' })).toBe('READINESS_UNAVAILABLE')
  // Raw details are never read: the SDK drops them, and a stray copy cannot name a reason.
  expect(
    nameRefusal({ reasonCode: undefined, details: { reasonCode: 'QUOTA_EXHAUSTED' } } as never)
  ).toBe('READINESS_UNAVAILABLE')
  // A 503 is the validated envelope only: code, retryable, class and an absent or UNAVAILABLE reason.
  expect(nameRefusal({ ...unavailable, reasonCode: undefined })).toBe('READINESS_UNAVAILABLE')
  for (const invalid of [
    { ...unavailable, retryable: false, reasonCode: undefined },
    { ...unavailable, errorClass: 'conflict', reasonCode: undefined },
    { ...unavailable, reasonCode: 'QUOTA_EXHAUSTED' },
    { ...unavailable, code: 'PI_LEAD_UNAVAILABLE', reasonCode: undefined },
    { ...unavailable, status: 502, reasonCode: undefined },
  ])
    expect(nameRefusal(invalid)).toBeUndefined()
  // A 409 must be a non-retryable conflict that does not claim UNAVAILABLE.
  expect(nameRefusal({ retryable: true })).toBeUndefined()
  expect(nameRefusal({ errorClass: 'runtime_unavailable' })).toBeUndefined()
  expect(nameRefusal({ reasonCode: 'READINESS_UNAVAILABLE' })).toBeUndefined()
  // Another request, status or code is not a readiness refusal.
  expect(nameRefusal({}, false)).toBeUndefined()
  expect(nameRefusal({ status: 500 })).toBeUndefined()
  expect(nameRefusal({ code: 'PI_LEAD_UNAVAILABLE' })).toBeUndefined()
  expect(nameRefusal({ code: 'PI_LEAD_FUNDING_CONFIRMATION_STALE' })).toBeUndefined()
})
test('child observation reads its page with read scope and opaque page parameters', async () => {
  const f = fixture()
  const data = {
    schemaVersion: 'pi-lead-dispatch/v1',
    intentId: authority.intentId,
    dispatchId: f.publication.dispatchId,
    executionId: prepared.executionId,
    attemptId: prepared.attemptId,
    runtimeSessionId: f.publication.runtimeSessionId,
    children: [],
    totalChildren: 0,
    complete: true,
  }
  f.answer(() => ({ data }))
  const composed = f.compose({ childrenSupported: true })
  const cursor = { acceptedAt: '2026-10-17T00:00:00Z', delegationId: `dlg_${'0'.repeat(26)}` }
  expect(
    await composed.adapter!.children!(authority, data.dispatchId, { limit: 1, after: cursor })
  ).toEqual(data)
  expect(f.calls).toEqual([
    {
      method: 'getPiDurableLeadChildren',
      operation: 'pi-durable.lead.children',
      parameters: { dispatchId: data.dispatchId, limit: 1, after: cursor },
      serviceScope: 'execution:read',
      key: undefined,
      issuedAt: undefined,
    },
  ])
})

test('missing children capability leaves ordinary lead composition enabled', () => {
  const f = fixture()
  const composed = f.compose({ childrenSupported: false })
  expect(composed.adapter).toBeDefined()
  expect(composed.adapter!.children).toBeUndefined()
  expect(composed.adapter!.dispatch).toBeFunction()
  expect(f.calls).toEqual([])
})

test('optional child target reads only with read scope and exact selectors', async () => {
  const f = fixture()
  const delegationId = `dlg_${'1'.repeat(26)}`
  const dispatchId = f.publication.dispatchId
  const data = {
    intentId: authority.intentId,
    dispatchId,
    child: { delegationId },
    target: null,
    unavailableReason: 'UNAVAILABLE',
  }
  let decoded = 0
  f.answer(() => ({ data }))
  const composed = f.compose({
    childTargetSupported: true,
    childTargetResponseSchema: {
      parse(value) {
        decoded++
        return value
      },
    },
  })
  expect(await composed.adapter!.childTarget!(authority, dispatchId, delegationId)).toEqual(data)
  expect(decoded).toBe(1)
  expect(f.calls).toEqual([
    {
      method: 'getPiDurableLeadChildTarget',
      operation: 'pi-durable.lead.child-target',
      parameters: { dispatchId, delegationId },
      serviceScope: 'execution:read',
      key: undefined,
      issuedAt: undefined,
    },
  ])
  const unsupported = f.compose({ childTargetSupported: false })
  expect(unsupported.adapter!.childTarget).toBeUndefined()
  expect(unsupported.adapter!.dispatch).toBeFunction()
})

test('the installed SDK supports every lead and child operation the relay carries', () => {
  expect(installedLeadSdkPort).toMatchObject({
    supported: true,
    childrenSupported: true,
    childTargetSupported: true,
    childCancelSupported: true,
    childPublicationSupported: true,
  })
})

test('dispatch asks for the turn hand-off target as requestedTarget, and sends none without one (adea-ai/adea#4)', async () => {
  const f = fixture()
  const composed = f.compose()
  const handoffTarget = {
    runtimeSessionId: 'ses_01JABCDEF0123456789ABCDEFG',
    taskId: '00000000-0000-4000-8000-0000000000f1',
    observedGeneration: 3,
  }
  await composed.adapter!.dispatch(
    { ...authority, handoffTarget },
    `lead-turn:${authority.intentId}`,
    prepared
  )
  await composed.adapter!.dispatch(authority, `lead-turn:${authority.intentId}`, prepared)
  // A target admitted without a task is not one the Control Plane takes.
  await composed.adapter!.dispatch(
    { ...authority, handoffTarget: { runtimeSessionId: 'ses_x', observedGeneration: 1 } },
    `lead-turn:${authority.intentId}`,
    prepared
  )
  const dispatched = f.calls.filter((call) => call.method === 'dispatchPiDurableLead')
  expect(dispatched.map((call) => call.parameters)).toEqual([
    {
      intentId: authority.intentId,
      preparationRef: prepared.preparationRef,
      requestedTarget: {
        sessionId: 'ses_01JABCDEF0123456789ABCDEFG',
        taskId: '00000000-0000-4000-8000-0000000000f1',
        generation: 3,
      },
    },
    { intentId: authority.intentId, preparationRef: prepared.preparationRef },
    { intentId: authority.intentId, preparationRef: prepared.preparationRef },
  ])
})
