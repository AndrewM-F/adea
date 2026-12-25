import { expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import {
  createLeadTurnRuntime,
  type LeadRuntimeStore,
  type LeadRuntimeAdapter,
} from '../src/server/lead-turn-runtime'

const intentId = '65a15864-a6b7-4c9c-9be3-cde31d9b3b8d'
const scope = { workspaceId: 'adea-workspace', intentId, userId: 'owner' }
const authority = {
  intentId,
  messageId: 'message',
  workspaceId: 'adea-workspace',
  controlPlaneWorkspaceId: `wsp_${'0'.repeat(26)}`,
  originalActorRef: 'user:owner' as const,
}
const binding = {
  schemaVersion: 'pi-lead-dispatch/v1',
  intentId,
  dispatchId: `dispatch_${'a'.repeat(32)}`,
  executionId: `exe_${'0'.repeat(26)}`,
  attemptId: `att_${'0'.repeat(26)}`,
  runtimeSessionId: `ses_${'0'.repeat(26)}`,
}
const selection = {
  workspaceId: authority.controlPlaneWorkspaceId,
  intentId,
  executionId: binding.executionId,
  attemptId: binding.attemptId,
  selectionRef: `msel_${'a'.repeat(32)}`,
  selectionRevision: 1,
  preparationRef: `prep_${'a'.repeat(32)}`,
  expiresAt: '2100-01-01T00:00:00Z',
}
const seal = { ckv: 2, nonce: 'n'.repeat(16), ciphertext: 'c'.repeat(40) }
test('a plain-text answer is withheld; only a sealed answer publishes', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  await f.service.dispatch(scope)
  f.adapter.status = async () => ({
    ...binding,
    state: 'completed',
    status: {
      observedAt: '2026-10-08T00:00:00Z',
      result: { output: { text: 'Authorized answer' } },
    },
  })
  await f.service.status(scope)
  expect(f.published).toEqual([])
  expect(f.calls).not.toContain('publish')
})
test('a sealed answer is published as sealed for the prompt, attested by the seal digest', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  await f.service.dispatch(scope)
  f.adapter.status = async () => ({
    ...binding,
    state: 'completed',
    status: { observedAt: '2026-10-08T00:00:00Z', result: { output: { sealed: seal } } },
  })
  let digest: unknown
  f.adapter.assertPublicationCurrent = async (input) => {
    digest = Reflect.get(input, 'resultContentDigest')
  }
  await f.service.status(scope)
  // The machine's canonical JSON of the seal: keys in order, nothing else.
  expect(digest).toBe(
    `sha256:${createHash('sha256')
      .update('{"ciphertext":"' + seal.ciphertext + '","ckv":2,"nonce":"' + seal.nonce + '"}')
      .digest('hex')}`
  )
  expect(f.published).toEqual([
    {
      bodySealed: {
        workspaceId: authority.controlPlaneWorkspaceId,
        messageId: authority.messageId,
        field: 'answer',
        ...seal,
      },
    },
  ])
})

test('a malformed sealed answer is withheld', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  await f.service.dispatch(scope)
  f.adapter.status = async () => ({
    ...binding,
    state: 'completed',
    status: {
      observedAt: '2026-10-08T00:00:00Z',
      result: { output: { sealed: { ckv: 2, nonce: 'short', ciphertext: 'c', text: 'x' } } },
    },
  })
  await f.service.status(scope)
  expect(f.published).toEqual([])
})

function fixture() {
  const calls: string[] = []
  const published: unknown[] = []
  let observed: Record<string, unknown> | undefined
  const store: LeadRuntimeStore = {
    async authorize() {
      calls.push('authorize')
      return authority
    },
    async read() {
      return observed as never
    },
    async prepare(_scope, pin) {
      calls.push('prepare')
      observed ??= {
        ...authority,
        ...pin,
        workspaceId: authority.workspaceId,
        state: 'prepared',
        preparationExpiresAt: pin.expiresAt,
      }
    },
    async pending() {
      calls.push('pending')
      observed = { ...observed, state: 'dispatch_pending' }
    },
    async observe(_scope, value) {
      calls.push('observe')
      observed = { ...observed, ...value } as never
      return observed as never
    },
    async recover(_scope, value) {
      calls.push('recover')
      observed = { ...observed, ...value } as never
      return observed as never
    },
    async cancelRequested() {
      calls.push('cancelRequested')
      // Stored once by the first request; a retry reads the same instant.
      observed = { cancelRequestedAt: '2026-10-08T00:01:00.000Z', ...observed } as never
    },
    async publish(_scope, _binding, body, check) {
      published.push(body)
      calls.push('publication-lock')
      await check()
      calls.push('publish')
      observed = { ...observed, publishedMessageId: 'agent-message' }
      return 'agent-message'
    },
  }
  const adapter: LeadRuntimeAdapter = {
    async prepare() {
      return selection
    },
    async dispatch(input) {
      calls.push(`dispatch:${input.originalActorRef}`)
      return { ...binding, state: 'running', replayed: false }
    },
    async status() {
      return { ...binding, state: 'running', status: { observedAt: '2026-10-08T00:00:00Z' } }
    },
    async progress() {
      return { ...binding, events: [], nextSequence: 0 }
    },
    async cancel() {
      calls.push('cancel')
      return { ...binding, state: 'cancelling', status: { observedAt: '2026-10-08T00:00:00Z' } }
    },
    async assertPublicationCurrent(input) {
      calls.push(`grant:${input.originalActorRef}`)
    },
  }
  return {
    calls,
    published,
    store,
    adapter,
    service: createLeadTurnRuntime({
      store,
      adapter,
      authorizeConfirmedStart: async () => selection,
    }),
  }
}

const childDelegationId = `dlg_${'0'.repeat(25)}3`
const childExecutionId = `exe_${'0'.repeat(25)}1`
const childAttemptId = `att_${'0'.repeat(25)}2`
const childRuntimeConnectionId = `rtc_${'0'.repeat(25)}4`
const childNativeSessionId = `ses_${'0'.repeat(25)}5`
const childNativeTaskId = `tsk_${'0'.repeat(25)}6`
const childAcceptedAt = '2026-10-08T00:00:00.000Z'

function childTargetResponse(patch: Record<string, any> = {}) {
  return {
    schemaVersion: 'pi-lead-dispatch/v1',
    ...binding,
    child: {
      delegationId: childDelegationId,
      childExecutionId,
      childAttemptId,
      role: 'researcher',
      state: 'completed',
      awaitingInput: false,
      stopRequested: false,
      acceptedAt: childAcceptedAt,
      updatedAt: childAcceptedAt,
      revision: 2,
    },
    target: {
      source: 'control_plane_reported',
      runtimeConnectionId: childRuntimeConnectionId,
      nativeSessionId: childNativeSessionId,
      nativeTaskId: childNativeTaskId,
      nativeState: 'running',
      observedAt: childAcceptedAt,
      observedGeneration: {
        schemaVersion: 'runtime-observed-generation/v1',
        attemptId: childAttemptId,
        turnKey: 'child-turn:one',
        inferenceId: 'native-inference-one',
        inferenceKey: 'child-turn:one:native-inference-one',
      },
    },
    ...patch,
  }
}

function readChildTarget(service: unknown, targetScope = scope, delegationId = childDelegationId) {
  const method = Reflect.get(service as object, 'childTarget')
  if (typeof method !== 'function') throw new Error('CHILD_TARGET_METHOD_MISSING')
  return method(targetScope, delegationId)
}

function expectUnavailable(result: unknown, reasonCode: string) {
  expect(result).toMatchObject({
    childTarget: { availability: 'unavailable', reasonCode },
  })
  expect(Object.keys(Reflect.get(result as object, 'childTarget') as object).toSorted()).toEqual([
    'availability',
    'reasonCode',
  ])
}

function expectUnavailableOrRejected(outcome: { value: unknown } | { error: unknown }) {
  if ('error' in outcome) {
    expect(outcome.error).toBeDefined()
    return
  }
  const childTarget = Reflect.get(outcome.value as object, 'childTarget')
  expect(childTarget).toMatchObject({ availability: 'unavailable' })
  expect([
    'NOT_DISPATCHED',
    'NOT_STARTED',
    'NOT_CONFIGURED',
    'UNAVAILABLE',
    'ADMISSION_SERVICE_UNAVAILABLE',
    'RUNTIME_UNAVAILABLE',
    'RUNTIME_RESPONSE_INVALID',
  ]).toContain(Reflect.get(childTarget as object, 'reasonCode'))
  expect(Object.keys(childTarget as object).toSorted()).toEqual(['availability', 'reasonCode'])
}

test('child target projects exact sampled metadata and drops generation and control fields', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  await f.service.dispatch(scope)
  const reads: unknown[] = []
  f.adapter.childTarget = async (readAuthority, dispatchId, delegationId) => {
    reads.push({ readAuthority, dispatchId, delegationId })
    return childTargetResponse()
  }
  f.calls.length = 0

  const effect = async () => {
    f.calls.push('unexpected-child-target-effect')
    throw new Error('unexpected effect during target observation')
  }
  Object.assign(f.store, {
    prepare: effect,
    pending: effect,
    observe: effect,
    recover: effect,
    cancelRequested: effect,
    publish: effect,
  })
  Object.assign(f.adapter, { dispatch: effect, status: effect, progress: effect, cancel: effect })
  const result = await readChildTarget(f.service)
  expect(reads).toEqual([
    { readAuthority: authority, dispatchId: binding.dispatchId, delegationId: childDelegationId },
  ])
  expect(result).toMatchObject({
    leadTurn: { intentId, dispatchId: binding.dispatchId, executionId: binding.executionId },
    childTarget: {
      availability: 'available',
      delegationId: childDelegationId,
      childExecutionId,
      childAttemptId,
      target: {
        source: 'control_plane_reported',
        runtimeConnectionId: childRuntimeConnectionId,
        nativeSessionId: childNativeSessionId,
        nativeTaskId: childNativeTaskId,
        nativeState: 'running',
        observedAt: childAcceptedAt,
      },
    },
  })
  const projected = Reflect.get(result as object, 'childTarget') as Record<string, any>
  expect(projected.target).not.toHaveProperty('observedGeneration')
  expect(projected.target).not.toHaveProperty('handle')
  expect(projected.target).not.toHaveProperty('grant')
  expect(JSON.stringify(result)).not.toContain('inferenceKey')
  expect(JSON.stringify(result)).not.toContain('cancel')
  expect(projected.target.nativeState).toBe('running')
  expect(projected.target.nativeState).not.toBe(
    Reflect.get(Reflect.get(result as object, 'childTarget') as object, 'state')
  )
  expect(f.calls).not.toContain('pending')
  expect(f.calls).not.toContain('cancelRequested')
  expect(f.calls).not.toContain('cancel')
  expect(f.calls.some((call) => call.startsWith('dispatch:'))).toBe(false)
})

function remoteSessionReference() {
  return {
    schemaVersion: 'pi-child-remote-session-reference/v1',
    source: 'control_plane_reported',
    basis: 'retained_native_attribution',
    runtimeConnectionId: childRuntimeConnectionId,
    nativeSessionId: childNativeSessionId,
    permission: 'none',
    history: 'adapter_journal_only',
    attachment: 'unavailable',
  }
}

test('remote owner observation preserves the selected child and refuses forged owner data', async () => {
  const owner = {
    schemaVersion: 'pi-child-owner-observation/v1',
    runtimeConnectionId: childRuntimeConnectionId,
    nativeSessionId: childNativeSessionId,
    ownerInstanceId: '00000000-0000-4000-8000-000000000005',
    permission: 'none',
  }
  for (const patch of [
    {},
    { permission: 'control' },
    { nativeSessionId: `ses_${'1'.repeat(26)}` },
    { admissionDigest: 'secret' },
  ]) {
    const f = fixture()
    await f.service.prepare(scope)
    await f.service.dispatch(scope)
    f.adapter.childTarget = async () =>
      childTargetResponse({ remoteOwnerObservation: { ...owner, ...patch } })
    const result = await readChildTarget(f.service)
    if (Object.keys(patch).length === 0) {
      expect(result.childRemoteOwner).toEqual({
        delegationId: childDelegationId,
        childExecutionId,
        childAttemptId,
        runtimeConnectionId: childRuntimeConnectionId,
        nativeSessionId: childNativeSessionId,
        ownerInstanceId: owner.ownerInstanceId,
        permission: 'none',
      })
    } else {
      expectUnavailable(result, 'RUNTIME_RESPONSE_INVALID')
      expect(result).not.toHaveProperty('childRemoteOwner')
    }
  }
})

test('child historical reference preserves canonical pins without adopting a RuntimeSession', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  await f.service.dispatch(scope)
  f.adapter.childTarget = async () =>
    childTargetResponse({
      remoteSessionReference: remoteSessionReference(),
    })
  f.calls.length = 0
  const result = await readChildTarget(f.service)
  expect(result.childRemoteSession).toEqual({
    availability: 'available',
    delegationId: childDelegationId,
    childExecutionId,
    childAttemptId,
    reference: remoteSessionReference(),
  })
  expect(result.childTarget.availability).toBe('available')
  expect(Object.keys(result.childRemoteSession.reference).toSorted()).toEqual([
    'attachment',
    'basis',
    'history',
    'nativeSessionId',
    'permission',
    'runtimeConnectionId',
    'schemaVersion',
    'source',
  ])
  expect(result.childRemoteSession).not.toHaveProperty('runtimeSessionId')
  expect(result.childRemoteSession).not.toHaveProperty('generation')
  expect(f.calls).toEqual(['authorize', 'authorize', 'authorize'])

  f.adapter.childTarget = async () =>
    childTargetResponse({
      target: null,
      unavailableReason: 'UNAVAILABLE',
      remoteSessionReference: remoteSessionReference(),
    })
  const historical = await readChildTarget(f.service)
  expect(historical.childTarget).toEqual({ availability: 'unavailable', reasonCode: 'UNAVAILABLE' })
  expect(historical.childRemoteSession).toEqual(result.childRemoteSession)

  for (const reasonCode of ['NOT_STARTED', 'NOT_CONFIGURED', 'UNAVAILABLE']) {
    f.adapter.childTarget = async () =>
      childTargetResponse({
        remoteSessionReference: null,
        remoteSessionReferenceUnavailableReason: reasonCode,
      })
    expect((await readChildTarget(f.service)).childRemoteSession).toEqual({
      availability: 'unavailable',
      reasonCode,
    })
  }
  f.adapter.childTarget = async () => childTargetResponse()
  expect(await readChildTarget(f.service)).not.toHaveProperty('childRemoteSession')
})

test('child historical reference rejects malformed proof without leaking a partial reference', async () => {
  const badReferences = [
    { remoteSessionReference: null },
    { remoteSessionReferenceUnavailableReason: 'UNAVAILABLE' },
    { remoteSessionReference: null, remoteSessionReferenceUnavailableReason: 'private-detail' },
    {
      remoteSessionReference: remoteSessionReference(),
      remoteSessionReferenceUnavailableReason: 'UNAVAILABLE',
    },
    ...[
      { schemaVersion: 'future' },
      { source: 'runtime_authenticated' },
      { basis: 'live' },
      { permission: 'cancel' },
      { history: 'transcript' },
      { attachment: 'available' },
      { runtimeConnectionId: 'invalid' },
      { nativeSessionId: 'invalid' },
      { runtimeConnectionId: `rtc_${'1'.repeat(26)}` },
      { nativeSessionId: `ses_${'1'.repeat(26)}` },
      { generation: 1 },
      { nativeConversationId: 7 },
      { grant: 'private-grant' },
    ].map((patch) => ({ remoteSessionReference: { ...remoteSessionReference(), ...patch } })),
    {
      remoteSessionReference: remoteSessionReference(),
      target: null,
      unavailableReason: 'UNAVAILABLE',
      child: {
        ...childTargetResponse().child,
        childAttemptId: undefined,
      },
    },
  ]
  for (const patch of badReferences) {
    const f = fixture()
    await f.service.prepare(scope)
    await f.service.dispatch(scope)
    f.adapter.childTarget = async () => childTargetResponse(patch)
    f.calls.length = 0
    const result = await readChildTarget(f.service)
    expectUnavailable(result, 'RUNTIME_RESPONSE_INVALID')
    expect(result).not.toHaveProperty('childRemoteSession')
    expect(JSON.stringify(result)).not.toContain('private-')
    expect(f.calls.every((call) => call === 'authorize')).toBe(true)
  }
})

test('child target reports bounded absence reasons without dispatching or calling an unsupported reader', async () => {
  const undispatched = fixture()
  let reads = 0
  undispatched.adapter.childTarget = async () => {
    reads++
    return childTargetResponse()
  }
  expectUnavailable(await readChildTarget(undispatched.service), 'NOT_DISPATCHED')
  expect(reads).toBe(0)

  const notStarted = fixture()
  await notStarted.service.prepare(scope)
  await notStarted.service.dispatch(scope)
  notStarted.adapter.childTarget = async () => {
    reads++
    return childTargetResponse({
      child: { ...childTargetResponse().child, childAttemptId: undefined },
      target: null,
      unavailableReason: 'NOT_STARTED',
    })
  }
  expectUnavailable(await readChildTarget(notStarted.service), 'NOT_STARTED')
  expect(reads).toBe(1)

  const unsupported = fixture()
  await unsupported.service.prepare(scope)
  await unsupported.service.dispatch(scope)
  const noTargetAdapter = { ...unsupported.adapter }
  Reflect.deleteProperty(noTargetAdapter, 'childTarget')
  const service = createLeadTurnRuntime({ store: unsupported.store, adapter: noTargetAdapter })
  unsupported.calls.length = 0
  expectUnavailable(await readChildTarget(service), 'ADMISSION_SERVICE_UNAVAILABLE')
  expect(unsupported.calls).not.toContain('pending')
})

test('child target rejects foreign dispatch, child selectors and malformed target authority claims', async () => {
  const mutations: Array<(data: Record<string, any>) => void> = [
    (data) => {
      data.dispatchId = `dispatch_${'f'.repeat(32)}`
    },
    (data) => {
      data.intentId = crypto.randomUUID()
    },
    (data) => {
      data.child.delegationId = `dlg_${'0'.repeat(25)}7`
    },
    (data) => {
      // CP owns child lineage; the product can independently reject parent/child conflation.
      data.child.childExecutionId = binding.executionId
    },
    (data) => {
      data.child.childAttemptId = binding.attemptId
    },
    (data) => {
      data.target.source = 'runtime_authenticated'
    },
    (data) => {
      data.target.cancelGrant = { allowed: true }
    },
  ]
  for (const mutate of mutations) {
    const f = fixture()
    await f.service.prepare(scope)
    await f.service.dispatch(scope)
    f.adapter.childTarget = async () => {
      const data = childTargetResponse() as Record<string, any>
      mutate(data)
      return data
    }
    f.calls.length = 0
    expectUnavailable(await readChildTarget(f.service), 'RUNTIME_RESPONSE_INVALID')
    expect(f.calls).not.toContain('pending')
    expect(f.calls).not.toContain('cancelRequested')
    expect(f.calls.some((call) => call.startsWith('dispatch:'))).toBe(false)
  }
})

test('child target masks reader errors and rechecks authority and retained dispatch identity after the read', async () => {
  const failed = fixture()
  await failed.service.prepare(scope)
  await failed.service.dispatch(scope)
  failed.adapter.childTarget = async () => {
    throw new Error('private child provider and session detail')
  }
  const unavailable = await readChildTarget(failed.service)
  expectUnavailable(unavailable, 'RUNTIME_UNAVAILABLE')
  expect(JSON.stringify(unavailable)).not.toContain('private child provider')

  const revoked = fixture()
  await revoked.service.prepare(scope)
  await revoked.service.dispatch(scope)
  revoked.adapter.childTarget = async () => {
    revoked.store.authorize = async () => {
      throw new Error('authority revoked private detail')
    }
    return childTargetResponse({ remoteSessionReference: remoteSessionReference() })
  }
  const revokedOutcome = await Promise.resolve(readChildTarget(revoked.service)).then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  )
  expectUnavailableOrRejected(revokedOutcome)

  const drifted = fixture()
  await drifted.service.prepare(scope)
  await drifted.service.dispatch(scope)
  const originalRead = drifted.store.read.bind(drifted.store)
  let readerReturned = false
  drifted.adapter.childTarget = async () => {
    readerReturned = true
    return childTargetResponse({ remoteSessionReference: remoteSessionReference() })
  }
  drifted.store.read = async (...args) => {
    const current = await originalRead(...args)
    return readerReturned && current
      ? ({ ...current, dispatchId: `dispatch_${'f'.repeat(32)}` } as never)
      : current
  }
  const driftOutcome = await Promise.resolve(readChildTarget(drifted.service)).then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  )
  expectUnavailableOrRejected(driftOutcome)
})

test('absent adapter fails closed without dispatch or pending execution claims', async () => {
  const f = fixture()
  const result = await createLeadTurnRuntime({ store: f.store }).dispatch(scope)
  expect(result).toMatchObject({
    state: 'blocked',
    availability: 'unavailable',
    reasonCode: 'ADMISSION_SERVICE_UNAVAILABLE',
  })
  expect(f.calls).not.toContain('pending')
})

test('lost acknowledgement recovers actual binding after preparation expires without start or funding', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  f.adapter.dispatch = async () => {
    throw new Error('lost acknowledgement')
  }
  await f.service.dispatch(scope)
  f.calls.length = 0
  f.adapter.prepare = async () => {
    throw new Error('admission must not run')
  }
  f.adapter.lookup = async (input) => {
    f.calls.push(`lookup:${input.originalActorRef}`)
    return {
      schemaVersion: 'pi-lead-lookup/v1',
      workspaceId: authority.controlPlaneWorkspaceId,
      intentId,
      receipt: { ...binding, state: 'dispatched' },
    }
  }
  const expired = createLeadTurnRuntime({
    store: f.store,
    adapter: f.adapter,
    now: () => new Date('2101-01-01T00:00:00Z'),
    authorizeConfirmedStart: async () => {
      throw new Error('funding must not run')
    },
  })
  expect(await expired.status(scope)).toMatchObject({
    state: 'running',
    runtimeSessionId: binding.runtimeSessionId,
  })
  expect(f.calls).toContain('lookup:user:owner')
  expect(f.calls).toContain('recover')
  expect(f.calls.some((call) => call.startsWith('dispatch:'))).toBe(false)
  expect(f.calls).not.toContain('pending')
  expect(f.calls).not.toContain('prepare')
  expect(await expired.status(scope)).toMatchObject({
    state: 'running',
    dispatchId: binding.dispatchId,
  })
  expect(f.calls.filter((call) => call.startsWith('lookup:'))).toHaveLength(1)
})

test('missing and incomplete lookup receipts retain pending without inventing a session or runtime state', async () => {
  for (const receipt of [
    null,
    {
      dispatchId: binding.dispatchId,
      executionId: binding.executionId,
      attemptId: binding.attemptId,
      state: 'dispatching',
    },
    {
      dispatchId: binding.dispatchId,
      executionId: binding.executionId,
      attemptId: binding.attemptId,
      state: 'reconciliation_required',
    },
  ]) {
    const f = fixture()
    await f.service.prepare(scope)
    f.adapter.dispatch = async () => {
      throw new Error('lost acknowledgement')
    }
    await f.service.dispatch(scope)
    f.calls.length = 0
    f.adapter.prepare = async () => {
      throw new Error('admission must not run')
    }
    f.adapter.lookup = async () => ({
      schemaVersion: 'pi-lead-lookup/v1',
      workspaceId: authority.controlPlaneWorkspaceId,
      intentId,
      receipt,
    })
    f.adapter.status = async () => {
      throw new Error('status must not run')
    }
    const result = await f.service.status(scope)
    expect(result).toMatchObject({ state: 'dispatch_pending' })
    expect(result).not.toHaveProperty('runtimeSessionId')
    expect(f.calls).not.toContain('recover')
    expect(f.calls).not.toContain('prepare')
    expect(f.calls).not.toContain('pending')
    expect(f.calls.some((call) => call.startsWith('dispatch:'))).toBe(false)
    expect(f.calls).not.toContain('publish')
  }
})

test('lookup refuses mismatched canonical pins and late authority changes before publication', async () => {
  for (const patch of [
    { workspaceId: 'wrong-workspace' },
    { intentId: crypto.randomUUID() },
    { receipt: { ...binding, attemptId: `att_${'1'.repeat(26)}`, state: 'dispatched' } },
  ]) {
    const f = fixture()
    await f.service.prepare(scope)
    f.adapter.dispatch = async () => {
      throw new Error('lost acknowledgement')
    }
    await f.service.dispatch(scope)
    f.calls.length = 0
    f.adapter.lookup = async () => ({
      schemaVersion: 'pi-lead-lookup/v1',
      workspaceId: authority.controlPlaneWorkspaceId,
      intentId,
      receipt: { ...binding, state: 'dispatched' },
      ...patch,
    })
    expect(await f.service.status(scope)).toMatchObject({
      state: 'dispatch_pending',
      reasonCode: 'RUNTIME_RESPONSE_INVALID',
    })
    expect(f.calls).not.toContain('recover')
    expect(f.calls).not.toContain('publish')
  }
  const f = fixture()
  await f.service.prepare(scope)
  f.adapter.dispatch = async () => {
    throw new Error('lost acknowledgement')
  }
  await f.service.dispatch(scope)
  f.adapter.lookup = async () => {
    f.store.authorize = async () => {
      throw new Error('Lead turn unavailable')
    }
    return {
      schemaVersion: 'pi-lead-lookup/v1',
      workspaceId: authority.controlPlaneWorkspaceId,
      intentId,
      receipt: { ...binding, state: 'dispatched' },
    }
  }
  await expect(f.service.status(scope)).rejects.toThrow('unavailable')
  expect(f.calls).not.toContain('recover')
  expect(f.calls).not.toContain('publish')
})

test('lookup denial retains pending and exposes no service/provider details or output', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  f.adapter.dispatch = async () => {
    throw new Error('lost acknowledgement')
  }
  await f.service.dispatch(scope)
  f.calls.length = 0
  f.adapter.lookup = async () => {
    throw new Error('revoked service grant private-detail')
  }
  const result = await f.service.status(scope)
  expect(result).toMatchObject({ state: 'dispatch_pending', reasonCode: 'RUNTIME_UNAVAILABLE' })
  expect(JSON.stringify(result)).not.toContain('private-detail')
  expect(f.calls).not.toContain('recover')
  expect(f.calls).not.toContain('publish')
})
test('configured transport still cannot start without trusted confirmed funding', async () => {
  const f = fixture()
  expect(
    await createLeadTurnRuntime({ store: f.store, adapter: f.adapter }).dispatch(scope)
  ).toMatchObject({ state: 'blocked', reasonCode: 'FUNDING_CONFIRMATION_REQUIRED' })
  expect(f.calls).not.toContain('pending')
})
test('prepare persists an exact binding without starting inference or creating a runtime session', async () => {
  const f = fixture()
  expect(await f.service.prepare(scope)).toMatchObject({
    state: 'prepared',
    selectionRef: selection.selectionRef,
    selectionRevision: 1,
    executionId: binding.executionId,
    attemptId: binding.attemptId,
  })
  expect(await f.service.snapshot(scope)).not.toHaveProperty('runtimeSessionId')
  expect(f.calls).not.toContain('pending')
  expect(f.calls.some((call) => call.startsWith('dispatch:'))).toBe(false)
})
test('persists repair identity before transport and keeps original human distinct from transport', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  f.calls.length = 0
  expect(await f.service.dispatch(scope)).toMatchObject({
    state: 'running',
    runtimeSessionId: binding.runtimeSessionId,
  })
  expect(f.calls.slice(0, 3)).toEqual(['authorize', 'pending', 'dispatch:user:owner'])
})
test('mismatched intent or canonical runtime session is refused', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  f.adapter.dispatch = async () => ({ ...binding, intentId: crypto.randomUUID(), state: 'running' })
  expect(await f.service.dispatch(scope)).toMatchObject({
    availability: 'unavailable',
    reasonCode: 'RUNTIME_RESPONSE_INVALID',
  })
  expect(f.calls).not.toContain('observe')
})
test('unknown transport outcome stays pending and cancel acknowledgement is not cancellation', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  f.adapter.dispatch = async () => {
    throw new Error('provider secret detail')
  }
  expect(await f.service.dispatch(scope)).toMatchObject({
    state: 'dispatch_pending',
    reasonCode: 'RUNTIME_UNAVAILABLE',
  })
  f.adapter.dispatch = async () => ({ ...binding, state: 'running' })
  await f.service.dispatch(scope)
  expect(await f.service.cancel(scope)).toMatchObject({ state: 'cancelling' })
  expect(f.calls).toContain('cancelRequested')
})
test('every cancel attempt carries the first request instant stored for the intent', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  await f.service.dispatch(scope)
  const issued: unknown[] = []
  const cancel = f.adapter.cancel
  f.adapter.cancel = async (input, dispatchId, key, issuedAt) => {
    issued.push(issuedAt)
    return cancel(input, dispatchId, key, issuedAt)
  }
  await f.service.cancel(scope)
  await f.service.cancel(scope)
  expect(issued).toEqual(['2026-10-08T00:01:00.000Z', '2026-10-08T00:01:00.000Z'])
})
test('completed output requires current trusted grant inside publication boundary', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  await f.service.dispatch(scope)
  f.adapter.status = async () => ({
    ...binding,
    state: 'completed',
    status: {
      observedAt: '2026-10-08T00:00:00Z',
      result: { output: { sealed: seal } },
    },
  })
  expect(await f.service.status(scope)).toMatchObject({
    state: 'completed',
    publishedMessageId: 'agent-message',
  })
  expect(
    f.calls.filter(
      (call) => call === 'publication-lock' || call.startsWith('grant:') || call === 'publish'
    )
  ).toEqual(['publication-lock', 'grant:user:owner', 'publish'])
})
test('missing or revoked publication authority never leaks terminal output', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  await f.service.dispatch(scope)
  f.adapter.status = async () => ({
    ...binding,
    state: 'completed',
    status: {
      result: { output: { sealed: seal } },
    },
  })
  f.adapter.assertPublicationCurrent = undefined
  const result = await f.service.status(scope)
  expect(result).toMatchObject({ state: 'completed', reasonCode: 'PUBLICATION_WITHHELD' })
  expect(JSON.stringify(result)).not.toContain(seal.ciphertext)
  expect(f.calls).not.toContain('publish')
  f.adapter.assertPublicationCurrent = async () => {
    throw new Error('revoked grant with private detail')
  }
  expect(await f.service.status(scope)).toMatchObject({ reasonCode: 'PUBLICATION_WITHHELD' })
  expect(f.calls).not.toContain('publish')
})
test('progress validates cursor ordering and projects no raw data or provider errors', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  await f.service.dispatch(scope)
  f.adapter.progress = async () => ({
    ...binding,
    events: [
      {
        handleId: 'runtime-handle',
        sequence: 1,
        occurredAt: '2026-10-08T00:00:00Z',
        type: 'output',
        data: { text: 'private answer', credential: 'secret' },
      },
    ],
    nextSequence: 1,
  })
  expect(await f.service.progress(scope, 0)).toMatchObject({
    nextSequence: 1,
    events: [{ sequence: 1, type: 'output' }],
  })
  expect(JSON.stringify(await f.service.progress(scope, 0))).not.toContain('private answer')
  expect(await f.service.progress(scope, 1)).toMatchObject({ events: [], nextSequence: 1 })
})

const statusEvent = (sequence: number, data: Record<string, unknown>) => ({
  handleId: 'runtime-handle',
  sequence,
  occurredAt: '2026-11-28T04:40:00Z',
  type: 'status',
  data,
})
test('progress names why an undecided run stopped, from the fixed cause list only', async () => {
  // Mac cert G1 (Nov 28): the machine left a run unknown because OpenCode Go was unreachable.
  // Its status event names the cause, so the turn can read as the provider, not only "Unknown".
  const f = fixture()
  await f.service.prepare(scope)
  await f.service.dispatch(scope)
  f.adapter.progress = async () => ({
    ...binding,
    events: [
      statusEvent(1, { state: 'running' }),
      statusEvent(2, {
        state: 'unknown',
        reasonCode: 'PI_INFERENCE_RECONCILIATION_REQUIRED',
        causeCode: 'provider_error',
      }),
      // A word outside the list, or a cause on any other state, is dropped.
      statusEvent(3, { state: 'unknown', causeCode: 'sk-provider-detail' }),
      statusEvent(4, { state: 'timed_out', causeCode: 'provider_error' }),
    ],
    nextSequence: 4,
  })
  const progress = await f.service.progress(scope, 0)
  expect(progress.events).toEqual([
    { sequence: 1, occurredAt: '2026-11-28T04:40:00Z', type: 'status', state: 'running' },
    {
      sequence: 2,
      occurredAt: '2026-11-28T04:40:00Z',
      type: 'status',
      state: 'unknown',
      causeCode: 'provider_error',
    },
    { sequence: 3, occurredAt: '2026-11-28T04:40:00Z', type: 'status', state: 'unknown' },
    { sequence: 4, occurredAt: '2026-11-28T04:40:00Z', type: 'status', state: 'timed_out' },
  ])
  expect(JSON.stringify(progress)).not.toContain('sk-provider-detail')
  expect(JSON.stringify(progress)).not.toContain('PI_INFERENCE_RECONCILIATION_REQUIRED')
})

const receiptOf = (receipt: unknown) => ({
  schemaVersion: 'pi-lead-lookup/v1',
  workspaceId: authority.controlPlaneWorkspaceId,
  intentId,
  receipt,
})

test('a prepared turn whose machine holds a receipt reads as running; one it cannot check stays prepared', async () => {
  const started = fixture()
  await started.service.prepare(scope)
  started.adapter.lookup = async () => receiptOf({ ...binding, state: 'dispatched' })
  expect(await started.service.status(scope)).toMatchObject({
    state: 'running',
    dispatchId: binding.dispatchId,
  })
  expect(started.calls).toContain('recover')
  expect(started.calls.some((call) => call.startsWith('dispatch:'))).toBe(false)

  for (const lookup of [
    async () => receiptOf(null),
    async () => {
      throw new Error('machine offline')
    },
  ]) {
    const f = fixture()
    await f.service.prepare(scope)
    f.adapter.lookup = lookup
    expect(await f.service.status(scope)).toMatchObject({
      state: 'prepared',
      availability: 'available',
    })
    expect(f.calls).not.toContain('recover')
  }
})

test('missing or expired preparation never persists a start or reaches inference', async () => {
  for (const invalid of [
    { ...selection, preparationRef: undefined },
    { ...selection, preparationRef: `prep_${'a'.repeat(32)}`, expiresAt: '2000-01-01T00:00:00Z' },
  ]) {
    const f = fixture()
    f.adapter.prepare = async () => invalid as never
    expect(await f.service.prepare(scope)).toMatchObject({
      state: 'blocked',
      reasonCode: 'RUNTIME_RESPONSE_INVALID',
    })
    expect(f.calls).not.toContain('prepare')
    expect(f.calls.some((call) => call.startsWith('dispatch:'))).toBe(false)
  }
})
test('changed preparation confirmation is refused and identical preparation replays the exact reference', async () => {
  const f = fixture()
  await f.service.prepare(scope)
  const changed = createLeadTurnRuntime({
    store: f.store,
    adapter: f.adapter,
    authorizeConfirmedStart: async () =>
      ({
        ...selection,
        preparationRef: `prep_${'b'.repeat(32)}`,
        expiresAt: '2100-01-01T00:00:00Z',
      }) as never,
  })
  expect(await changed.dispatch(scope)).toMatchObject({
    state: 'prepared',
    reasonCode: 'RUNTIME_RESPONSE_INVALID',
  })
  expect(f.calls).not.toContain('pending')
  const references: unknown[] = []
  f.adapter.dispatch = async (_authority, _key, pin) => {
    references.push(pin.preparationRef)
    return { ...binding, state: 'running' }
  }
  await f.service.dispatch(scope)
  await f.service.dispatch(scope)
  expect(references).toEqual([`prep_${'a'.repeat(32)}`, `prep_${'a'.repeat(32)}`])
})
